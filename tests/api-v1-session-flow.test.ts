import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import type { FileDiffInfo } from "@opencode/client";
import {
  OpenCodeHistory,
  type OpenCodeHistoryClient,
  type OpenCodeHistoryReporting,
} from "../src/backends/opencode/opencode-history";
import { configSchema } from "../src/config";
import { decodeSettings } from "../src/config/settings-errors";
import {
  flockCommand,
  setDefaultLockCommandForTests,
} from "../src/lib/unix-socket";
import { gatewayFeatures } from "../src/observability/dashboard/api/v1/features";
import { startApiV1Server } from "../src/observability/dashboard/api/v1/server";
import {
  type SessionFlowSource,
  createSessionFlowApi,
} from "../src/observability/dashboard/api/v1/session-flow/routes";
import type {
  V1SessionDiff,
  V1SessionFlow,
  V1SessionTranscript,
} from "../src/observability/dashboard/api/v1/session-flow/types";
import { apiToken } from "../src/observability/dashboard/api/v1/token";
import type { ApiV1Source } from "../src/observability/dashboard/api/v1/types";
import {
  MAX_SESSION_DIFF_FILES,
  type HistoryEntryPage,
  type HistoryFileDiff,
} from "../src/shared/session-history";
import example from "../stargate.example.json";
import {
  childDirectory,
  ownership,
  privateDirectory,
  removeDirectories,
} from "./subspace-fixture";

beforeAll(() => {
  if (ownership.lockCommand) {
    setDefaultLockCommandForTests(ownership.lockCommand);
  }
});

afterAll(() => {
  setDefaultLockCommandForTests(flockCommand);
});

afterEach(async () => {
  await removeDirectories();
});

function stubApiSource(
  features: ReturnType<typeof gatewayFeatures>,
): ApiV1Source {
  const fleet = async () => ({
    apiVersion: 1 as const,
    generatedAt: 1_750_000_000_000,
    name: "Aurora",
    admiral: null,
    ships: [],
    longestIdle: null,
  });

  return {
    fleet,
    ship: async () => undefined,
    crew: async () => undefined,
    gatewayFeatures: () => features,
    officer: {
      fleet,
      ship: async () => undefined,
      crew: async () => undefined,
    },
  };
}

function unixStatus(socketPath: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, path, method: "GET", agent: false },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );

    req.on("error", reject);
    req.end();
  });
}

async function reservePort() {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null),
  });

  const port = probe.port;
  await probe.stop(true);

  return port;
}

describe("Session Flow configuration and gateway feature flag", () => {
  test("api.sessionFlow defaults off, omits feature when disabled, and advertises when enabled", () => {
    const disabled = decodeSettings(configSchema, {
      ...example,
      api: { listen: "127.0.0.1:8484" },
    });

    expect(disabled.api?.sessionFlow).toBeUndefined();
    expect(
      gatewayFeatures(disabled).some(
        (feature) => feature.key === "api.sessionFlow",
      ),
    ).toBe(false);

    const enabled = decodeSettings(configSchema, {
      ...example,
      api: { listen: "127.0.0.1:8484", sessionFlow: true },
    });

    expect(enabled.api?.sessionFlow).toBe(true);
    expect(gatewayFeatures(enabled)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "api.sessionFlow",
          enabled: true,
          defaultEnabled: false,
        }),
      ]),
    );

    expect(() =>
      decodeSettings(configSchema, {
        ...example,
        api: { listen: "127.0.0.1:8484", sessionFlow: "yes" },
      }),
    ).toThrow("expected boolean");
  });
});

describe("Session Flow HTTP routes, security boundaries, transcripts, and diffs", () => {
  const sampleFlow: V1SessionFlow = {
    apiVersion: 1,
    generatedAt: 1_750_000_000_000,
    fleetName: "Aurora",
    age: "24h",
    sessions: [
      {
        id: "ses_captain",
        sessionId: "ses_captain",
        agentId: "lyra",
        member: null,
        name: "Captain Lyra",
        shipName: "Starlight",
        role: "captain",
        parentId: null,
        parentSessionId: null,
        depth: 0,
        backend: "opencode",
        model: "anthropic/claude-opus-4-6",
        status: "streaming",
        summary: "irc · streaming",
        createdAt: 1_749_999_000_000,
        updatedAt: 1_750_000_000_000,
        diffsSupported: true,
        streamSupported: true,
        children: [],
      },
    ],
    threads: [],
  };

  const entryCalls: { sessionID: string; order: string | undefined }[] = [];

  const opencodeTranscript: HistoryEntryPage = {
    entries: [
      {
        id: "msg_u1",
        role: "user",
        createdAt: 1_750_000_001_000,
        parts: [
          {
            type: "text",
            text: "s=irc;c=%23bridge;t=msg_reply_9;m=msg_reply_9;u=operator;r=msg_root_1\n\nAudit the diff parser.",
          },
        ],
      },
      {
        id: "msg_a1",
        role: "assistant",
        createdAt: 1_750_000_002_000,
        model: "anthropic/claude-opus-4-6",
        parts: [
          { type: "reasoning", text: "Checking OpenCode diff bounds first." },
          {
            type: "tool",
            name: "read",
            status: "completed",
            input: JSON.stringify({ filePath: "src/diff.ts" }),
            output: "file contents",
            sessionID: "ses_sub_1",
          },
          { type: "text", text: "Verified bounded patch truncation." },
        ],
      },
    ],
    cursor: "next-page-token",
  };

  const stubFlowSource: SessionFlowSource = {
    async flow(age) {
      return { ...sampleFlow, age };
    },
    async owner(sessionId) {
      if (sessionId === "ses_opencode") {
        return {
          agentId: "lyra",
          member: "talia",
          backend: "opencode",
          diffsSupported: true,
        };
      }

      if (sessionId === "ses_claude") {
        return {
          agentId: "claude-ship",
          member: null,
          backend: "claude",
          diffsSupported: false,
        };
      }

      return;
    },
    async entries(_agentId, input) {
      entryCalls.push({ sessionID: input.sessionID, order: input.order });

      if (input.sessionID === "ses_opencode") {
        const entries =
          input.order === "desc"
            ? opencodeTranscript.entries.toReversed()
            : opencodeTranscript.entries;

        return { ...opencodeTranscript, entries };
      }

      if (input.sessionID === "ses_claude") {
        const entries = [
          {
            id: "claude_u1",
            role: "user" as const,
            createdAt: 1_750_000_000_000,
            parts: [{ type: "text" as const, text: "Summarise logs." }],
          },
          {
            id: "claude_a1",
            role: "assistant" as const,
            createdAt: 1_750_000_001_000,
            parts: [{ type: "text" as const, text: "All services healthy." }],
          },
        ];

        return {
          entries: input.order === "desc" ? entries.toReversed() : entries,
        };
      }

      return;
    },
    async diff(_agentId, sessionId) {
      if (sessionId === "ses_opencode") {
        const files: HistoryFileDiff[] = [
          {
            path: "src/session-flow.ts",
            status: "modified",
            additions: 12,
            deletions: 3,
            patch: "@@ -1,3 +1,12 @@\n-old\n+new\n",
          },
        ];

        return { supported: true, files, totalFiles: 1 };
      }

      if (sessionId === "ses_claude") {
        return { supported: false, files: [], totalFiles: 0 };
      }

      return;
    },
  };

  test("enforces operator bearer auth, GET/HEAD only, Cache-Control: no-store, disabled 404, and officer Unix socket 404", async () => {
    const dir = await privateDirectory("sg-");
    const officerDir = await childDirectory(dir, "lyra", 0o700);
    const controller = new AbortController();

    try {
      const officerSocket = join(officerDir, "fleet-api.sock");
      const token = await apiToken(dir);
      const auth = { Authorization: `Bearer ${token}` };

      // 1. When disabled (no sessionFlow handler), operator listener answers 404.
      const disabledPort = await reservePort();

      const disabledServer = await startApiV1Server({
        config: { listen: `127.0.0.1:${disabledPort}` },
        dataDirectory: dir,
        source: stubApiSource([]),
        diff: () => [],
        gateway: {
          version: "test",
          startedAt: 1,
          opencodeVersion: async () => null,
        },
        signal: controller.signal,
      });

      try {
        const disabledRes = await fetch(
          new URL("/api/v1/session-flow", disabledServer.url),
          { headers: auth },
        );

        expect(disabledRes.status).toBe(404);
      } finally {
        await disabledServer.stop();
      }

      // 2. When enabled on operator listener + officer Unix socket present:
      const enabledPort = await reservePort();

      const server = await startApiV1Server({
        config: { listen: `127.0.0.1:${enabledPort}`, sessionFlow: true },
        officers: [{ officer: "lyra", socketPath: officerSocket }],
        dataDirectory: dir,
        source: stubApiSource([
          {
            key: "api.sessionFlow",
            label: "Session Flow",
            enabled: true,
            defaultEnabled: false,
          },
        ]),
        diff: () => [],
        sessionFlow: createSessionFlowApi(stubFlowSource),
        gateway: {
          version: "test",
          startedAt: 1,
          opencodeVersion: async () => null,
        },
        signal: controller.signal,
      });

      try {
        // Missing bearer -> 401
        const unauth = await fetch(new URL("/api/v1/session-flow", server.url));
        expect(unauth.status).toBe(401);

        // Mutation -> 405
        const post = await fetch(new URL("/api/v1/session-flow", server.url), {
          method: "POST",
          headers: auth,
        });

        expect(post.status).toBe(405);

        // Valid GET -> 200 with security headers
        const ok = await fetch(
          new URL("/api/v1/session-flow?age=6h", server.url),
          { headers: auth },
        );

        expect(ok.status).toBe(200);
        expect(ok.headers.get("cache-control")).toBe("no-store");
        expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
        const flowBody = (await ok.json()) as V1SessionFlow;
        expect(flowBody.age).toBe("6h");
        expect(flowBody.sessions).toHaveLength(1);

        // HEAD -> 200 empty body
        const head = await fetch(new URL("/api/v1/session-flow", server.url), {
          method: "HEAD",
          headers: auth,
        });

        expect(head.status).toBe(200);
        expect(await head.text()).toBe("");

        // OpenCode transcript -> 200 with threadId, reasoning, tool input/output, childSessionId
        const transcriptRes = await fetch(
          new URL(
            "/api/v1/session-flow/sessions/ses_opencode/transcript?detail=full&limit=20",
            server.url,
          ),
          { headers: auth },
        );

        expect(transcriptRes.status).toBe(200);
        expect(entryCalls.at(-1)).toEqual({
          sessionID: "ses_opencode",
          order: "desc",
        });
        const transcript = (await transcriptRes.json()) as V1SessionTranscript;
        expect(transcript.sessionId).toBe("ses_opencode");
        expect(transcript.member).toBe("talia");
        expect(transcript.diffsSupported).toBe(true);
        expect(transcript.nextCursor).toBe("next-page-token");
        expect(transcript.turns).toHaveLength(1);
        expect(transcript.turns[0]?.threadId).toBe("irc:#bridge:msg_root_1");
        expect(transcript.turns[0]?.items).toEqual([
          {
            kind: "prompt",
            author: "operator",
            text: "s=irc;c=%23bridge;t=msg_reply_9;m=msg_reply_9;u=operator;r=msg_root_1\n\nAudit the diff parser.",
          },
          { kind: "reasoning", text: "Checking OpenCode diff bounds first." },
          {
            kind: "tool",
            name: "read",
            summary: "read · src/diff.ts",
            status: "completed",
            input: JSON.stringify({ filePath: "src/diff.ts" }),
            output: "file contents",
            childSessionId: "ses_sub_1",
          },
          { kind: "reply", text: "Verified bounded patch truncation." },
        ]);

        // OpenCode diff -> 200 with unified patch
        const diffRes = await fetch(
          new URL(
            "/api/v1/session-flow/sessions/ses_opencode/diff",
            server.url,
          ),
          { headers: auth },
        );

        expect(diffRes.status).toBe(200);
        const diff = (await diffRes.json()) as V1SessionDiff;
        expect(diff.supported).toBe(true);
        expect(diff.additions).toBe(12);
        expect(diff.deletions).toBe(3);
        expect(diff.files[0]?.summary).toBe("Modified · +12 -3");

        // Claude session transcript + empty-diff 200 OK (EX-04)
        const claudeDiffRes = await fetch(
          new URL("/api/v1/session-flow/sessions/ses_claude/diff", server.url),
          { headers: auth },
        );

        expect(claudeDiffRes.status).toBe(200);
        const claudeDiff = (await claudeDiffRes.json()) as V1SessionDiff;
        expect(claudeDiff.supported).toBe(false);
        expect(claudeDiff.files).toEqual([]);

        // Foreign session ID -> 404 on both transcript and diff (EX-04)
        expect(
          (
            await fetch(
              new URL(
                "/api/v1/session-flow/sessions/ses_foreign/transcript",
                server.url,
              ),
              { headers: auth },
            )
          ).status,
        ).toBe(404);
        expect(
          (
            await fetch(
              new URL(
                "/api/v1/session-flow/sessions/ses_foreign/diff",
                server.url,
              ),
              { headers: auth },
            )
          ).status,
        ).toBe(404);

        // Invalid query parameters -> 400
        expect(
          (
            await fetch(new URL("/api/v1/session-flow?age=99d", server.url), {
              headers: auth,
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await fetch(
              new URL(
                "/api/v1/session-flow/sessions/ses_opencode/transcript?limit=999",
                server.url,
              ),
              { headers: auth },
            )
          ).status,
        ).toBe(400);
        expect(
          (
            await fetch(
              new URL(
                "/api/v1/session-flow/sessions/ses_opencode/diff?extra=1",
                server.url,
              ),
              { headers: auth },
            )
          ).status,
        ).toBe(400);
        expect(
          (
            await fetch(
              new URL(
                `/api/v1/session-flow/sessions/${"x".repeat(513)}/transcript`,
                server.url,
              ),
              { headers: auth },
            )
          ).status,
        ).toBe(404);

        // Officer Unix socket MUST always return 404 on all Session Flow routes
        expect(await unixStatus(officerSocket, "/api/v1/fleet")).toBe(200);
        expect(await unixStatus(officerSocket, "/api/v1/session-flow")).toBe(
          404,
        );
        expect(
          await unixStatus(
            officerSocket,
            "/api/v1/session-flow/sessions/ses_opencode/transcript",
          ),
        ).toBe(404);
        expect(
          await unixStatus(
            officerSocket,
            "/api/v1/session-flow/sessions/ses_opencode/diff",
          ),
        ).toBe(404);
        expect(
          await unixStatus(officerSocket, "/api/v1/events?agent=lyra"),
        ).toBe(404);
      } finally {
        await server.stop();
      }
    } finally {
      controller.abort();
    }
  });

  test("OpenCodeHistory.diff bounds file count and byte size cleanly", async () => {
    const manyFiles: FileDiffInfo[] = Array.from(
      { length: MAX_SESSION_DIFF_FILES + 5 },
      (_, index) => ({
        file: `src/file-${index}.ts`,
        patch: `@@ -1 +1 @@\n-old ${index}\n+new ${index}\n`,
        additions: 1,
        deletions: 1,
        status: "modified" as const,
      }),
    );

    const reporting: OpenCodeHistoryReporting = {
      historyRoots: async () => ({ sessions: [] }),
      historyDescribe: async () => ({ sessions: [] }),
      historyChildren: async () => ({ sessions: [] }),
      historyEntries: async () => ({ entries: [] }),
    };

    const client: OpenCodeHistoryClient = {
      session: {
        get: async () => ({ id: "ses_1", time: { created: 1, updated: 2 } }),
        list: async () => ({ data: [], cursor: {} }),
        diff: async () => manyFiles,
      },
      message: {
        list: async () => ({ data: [], cursor: {} }),
      },
      rpc: () => reporting,
    };

    const history = new OpenCodeHistory(client, "/work");
    const result = await history.diff("ses_1", new AbortController().signal);
    expect(result.files).toHaveLength(MAX_SESSION_DIFF_FILES);
    expect(result.totalFiles).toBe(MAX_SESSION_DIFF_FILES + 5);
    expect(result.truncated).toBe(true);

    // Pi crew sessions proxied under OpenCode gracefully return empty diffs.
    const piResult = await history.diff(
      "pi:worker-1",
      new AbortController().signal,
    );

    expect(piResult).toEqual({ files: [], totalFiles: 0 });
  });
});
