import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@opencode/client";
import { Schema } from "effect";
import {
  bindEngineerProbe,
  engineerProbeBackend,
} from "../src/app/usage-guard";
import { OpenCodeBackend } from "../src/backends/opencode/opencode";
import { backendSchema } from "../src/config";
import { containsCredential } from "../src/lib/credentials";
import {
  type EngineerProbeBackend,
  EngineerProbeResponder,
  type EngineerProbeResult,
  engineerProbe,
  engineerProbeTag,
  unsupportedWarnings,
  probePrompt,
} from "../src/transports/irc/engineer-probe";
import wire from "./fixtures/engineer-probe-wire.json";
import { until } from "./irc-fixture";

/**
 * The Engineer probe through the real OpenCodeBackend against local HTTP
 * servers: what the client throws, and which model the probe names.
 */
const { nonce } = wire;
const exampleModel = { providerID: "example", id: "model" };
const signal = new AbortController().signal;

type Model = { providerID: string; id: string };

/** One OpenCode backend at `url`, with any extra backend settings. */
function opencodeBackend(url: string, config: Record<string, unknown> = {}) {
  const decoded = Schema.decodeUnknownSync(backendSchema)({
    type: "opencode",
    url,
    directory: "/workspace",
    ...config,
  });

  if (decoded.type !== "opencode") {
    throw new Error("expected OpenCode");
  }

  return new OpenCodeBackend(decoded);
}

/**
 * What `experimental.generate.text` (@opencode/client 2.3.2) actually throws,
 * through OpenCodeBackend.projectChatGenerate against a local HTTP server:
 * declared statuses (400, 401, 404, 422, 502, 503) throw the server's error
 * body on an Error named by `_tag`; other statuses throw
 * ClientError("UnexpectedStatus") with `{status}`; a failed fetch throws
 * ClientError("Transport") with the socket error as its cause.
 */
describe("OpenCode generate failures", () => {
  /** The fixed model, so only the generate failure decides. */
  const probeBackend = (instance: OpenCodeBackend): EngineerProbeBackend => ({
    probe: {
      model: async () => exampleModel,
      echo: (prompt, expected, model, on) =>
        instance.generateEcho(prompt, expected, model, on),
    },
    blocked: async () => false,
  });

  /** `response` for generate; the officer's directory lists no models. */
  const answer = async (response: () => Response) => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/api/model"
          ? Response.json({ data: [] })
          : response(),
    });

    try {
      return await engineerProbe(
        nonce,
        probeBackend(opencodeBackend(`http://127.0.0.1:${server.port}`)),
        signal,
      );
    } finally {
      await server.stop(true);
    }
  };

  const json = (status: number, body: unknown) => () =>
    Response.json(body, { status });

  test("a generic routing or proxy 404 stays inconclusive", async () => {
    expect(
      await answer(
        () =>
          new Response("<h1>Not Found</h1>", {
            status: 404,
            headers: { "content-type": "text/html" },
          }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
    expect(await answer(json(404, { message: "no route" }))).toEqual({
      verdict: "unknown",
      reason: "provider",
    });
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "provider",
          status: 404,
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
  });

  test("transient model-service errors stay inconclusive", async () => {
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "overloaded",
          message: "model overloaded",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
    expect(
      await answer(
        json(503, { _tag: "ServiceUnavailableError", message: "x" }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
    expect(
      await answer(json(502, { _tag: "ModelUnavailableError", message: "x" })),
    ).toEqual({ verdict: "unknown", reason: "provider" });
  });

  test("the server's typed model lookup is definitive", async () => {
    expect(
      await answer(
        json(404, {
          _tag: "ModelNotFoundError",
          providerID: "example",
          modelID: "missing",
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "failed", reason: "model" });
    expect(
      await answer(
        json(422, {
          _tag: "UnsupportedModelError",
          providerID: "example",
          modelID: "image-only",
          capability: "text",
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "failed", reason: "model" });
  });

  test("quota, auth and timeout statuses", async () => {
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "rate_limit",
          status: 429,
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "quota" });
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "authentication",
          status: 401,
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "auth" });
    expect(await answer(json(429, {}))).toEqual({
      verdict: "unknown",
      reason: "quota",
    });
    expect(await answer(json(504, {}))).toEqual({
      verdict: "unknown",
      reason: "timeout",
    });
  });

  test("the gateway's own OpenCode server refused: unreached", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = server.port;
    await server.stop(true);

    expect(
      await engineerProbe(
        nonce,
        probeBackend(opencodeBackend(`http://127.0.0.1:${port}`)),
        signal,
      ),
    ).toEqual({ verdict: "failed", reason: "unreached" });
  });

  test("a reply credential redaction would rewrite still proves the round trip", async () => {
    const reply = `Token: ${nonce}`;
    let prompt = "";

    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        prompt = Schema.decodeUnknownSync(
          Schema.Struct({ prompt: Schema.String }),
        )(await request.json()).prompt;

        return Response.json({ data: { text: reply } });
      },
    });

    try {
      const instance = opencodeBackend(`http://127.0.0.1:${server.port}`);

      // The redacting path loses the nonce; the probe checks the raw reply.
      expect(await instance.projectChatGenerate("x", signal)).toBe(
        "Token: [REDACTED]",
      );
      expect(
        await engineerProbe(nonce, probeBackend(instance), signal),
      ).toEqual({ verdict: "ok", reason: "ok" });
      expect(prompt).toBe(probePrompt(nonce));
      expect(containsCredential(prompt)).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("a server that never answers: Transport error, unknown,timeout", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Promise<Response>(() => {}),
    });

    try {
      const instance = opencodeBackend(`http://127.0.0.1:${server.port}`);

      const thrown = await instance
        .generateEcho("x", nonce, exampleModel, AbortSignal.timeout(100))
        .catch((error: unknown) => error);

      // The installed client wraps the aborted fetch.
      expect(thrown).toBeInstanceOf(ClientError);
      expect(thrown instanceof ClientError ? thrown.reason : "").toBe(
        "Transport",
      );
      expect(
        await engineerProbe(
          nonce,
          probeBackend(instance),
          AbortSignal.timeout(100),
        ),
      ).toEqual({ verdict: "unknown", reason: "timeout" });
    } finally {
      await server.stop(true);
    }
  });
});

describe("probeModel: the model the probe names", () => {
  const live = { providerID: "claude-proxy", id: "claude-live" };
  const configured = { providerID: "openai-proxy", id: "gpt-configured" };
  const agentModel = { providerID: "codex", id: "agent-model" };

  /**
   * A local OpenCode server for the pinned session `ses_pinned` and the agent
   * `officer` (any other ID fails the test), and generate: ok only for
   * `working`, a typed model failure for anything in `missing`. Records every
   * request.
   */
  async function opencode(options: {
    session?: Model;
    sessionStatus?: number;
    agent?: Model;
    working?: Model;
    missing?: Model[];
    missingTag?: "ModelNotFoundError" | "ProviderNotFoundError";
    listed?: Model[];
    listStatus?: number;
  }) {
    const requests: { path: string; model?: unknown }[] = [];
    const violations: string[] = [];

    const check = (what: string, actual: string | null, expected: string) => {
      if (actual !== expected) {
        violations.push(`${what}: ${actual ?? "missing"}`);
      }
    };

    const same = (a: unknown, b: Model | undefined) =>
      b !== undefined && JSON.stringify(a) === JSON.stringify(b);

    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const { pathname, searchParams } = new URL(request.url);

        if (pathname.startsWith("/api/session/")) {
          requests.push({ path: "session" });
          check("session", pathname, "/api/session/ses_pinned");

          if (options.sessionStatus !== undefined) {
            return new Response("unavailable", {
              status: options.sessionStatus,
            });
          }

          return Response.json({
            data: { id: "ses_pinned", model: options.session },
          });
        }

        if (pathname.startsWith("/api/agent/")) {
          requests.push({ path: "agent" });
          check("agent", pathname, "/api/agent/officer");
          check(
            "agent location",
            searchParams.get("location[directory]"),
            "/workspace",
          );

          return Response.json({
            data: { id: "officer", model: options.agent },
            location: { directory: "/workspace" },
          });
        }

        if (pathname === "/api/model") {
          requests.push({ path: "models" });
          check(
            "models location",
            searchParams.get("location[directory]"),
            "/workspace",
          );
          check("models types", searchParams.get("types"), "chat");

          return options.listStatus === undefined
            ? Response.json({
                data: [
                  ...(options.listed ?? []).map((item) => ({
                    ...item,
                    enabled: true,
                    variants: [],
                  })),
                  // A disabled entry never counts.
                  { ...live, id: "disabled", enabled: false, variants: [] },
                ],
              })
            : new Response("unavailable", { status: options.listStatus });
        }

        const { model } = Schema.decodeUnknownSync(
          Schema.Struct({ model: Schema.optional(Schema.Unknown) }),
        )(await request.json());

        requests.push({ path: "generate", model });

        if (options.missing?.some((item) => same(model, item))) {
          return Response.json(
            {
              _tag: options.missingTag ?? "ModelNotFoundError",
              providerID: "x",
              modelID: "x",
              message: "x",
            },
            { status: 404 },
          );
        }

        return Response.json({
          data: { text: same(model, options.working) ? `Sure: ${nonce}` : "?" },
        });
      },
    });

    return {
      paths: () => requests.map((item) => item.path),
      generated: () =>
        requests
          .filter((item) => item.path === "generate")
          .map((item) => item.model),
      backendFor: (config: Record<string, unknown>) =>
        opencodeBackend(`http://127.0.0.1:${server.port}`, config),
      port: server.port,
      stop: async () => {
        await server.stop(true);
        expect(violations).toEqual([]);
      },
    };
  }

  /** The probe as the runtime binds it (`engineerProbeBackend`). */
  const run = (
    instance: OpenCodeBackend,
    guard?: { enabled: boolean; stateFile: string },
    on = signal,
  ) => engineerProbe(nonce, engineerProbeBackend(instance, guard), on);

  const ok: EngineerProbeResult = { verdict: "ok", reason: "ok" };

  const unsupported: EngineerProbeResult = {
    verdict: "unknown",
    reason: "unsupported",
  };

  test("pinned session first, even when backend.model and the agent differ", async () => {
    const server = await opencode({
      session: live,
      agent: agentModel,
      working: live,
    });

    try {
      expect(
        await run(
          server.backendFor({
            sessionID: "ses_pinned",
            model: configured,
            agent: "officer",
          }),
        ),
      ).toEqual(ok);
      expect(server.paths()).toEqual(["session", "generate"]);
      expect(server.generated()).toEqual([live]);
    } finally {
      await server.stop();
    }
  });

  test("without a pinned session: backend.model, then the agent's model", async () => {
    const byModel = await opencode({ agent: agentModel, working: configured });
    const byAgent = await opencode({ agent: agentModel, working: agentModel });

    try {
      expect(
        await run(byModel.backendFor({ model: configured, agent: "officer" })),
      ).toEqual(ok);
      expect(byModel.paths()).toEqual(["generate"]);
      expect(byModel.generated()).toEqual([configured]);

      expect(await run(byAgent.backendFor({ agent: "officer" }))).toEqual(ok);
      expect(byAgent.paths()).toEqual(["agent", "generate"]);
      expect(byAgent.generated()).toEqual([agentModel]);
    } finally {
      await byModel.stop();
      await byAgent.stop();
    }
  });

  test("a typed model failure on the live session model: failed,model", async () => {
    const server = await opencode({ session: live, missing: [live] });

    try {
      expect(await run(server.backendFor({ sessionID: "ses_pinned" }))).toEqual(
        { verdict: "failed", reason: "model" },
      );
    } finally {
      await server.stop();
    }
  });

  test("a pinned session without a stored model: unsupported, nothing guessed", async () => {
    const server = await opencode({ agent: agentModel, working: configured });

    try {
      expect(
        await run(
          server.backendFor({
            sessionID: "ses_pinned",
            model: configured,
            agent: "officer",
          }),
        ),
      ).toEqual(unsupported);
      expect(server.paths()).toEqual(["session"]);
    } finally {
      await server.stop();
    }
  });

  test("no model resolves: unsupported, with no generate call", async () => {
    const server = await opencode({ working: live });

    try {
      expect(await run(server.backendFor({}))).toEqual(unsupported);
      expect(await run(server.backendFor({ agent: "officer" }))).toEqual(
        unsupported,
      );
      expect(server.generated()).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  test("a failed session read is classified, with no fallthrough", async () => {
    const server = await opencode({
      sessionStatus: 500,
      agent: agentModel,
      working: configured,
    });

    try {
      expect(
        await run(
          server.backendFor({
            sessionID: "ses_pinned",
            model: configured,
            agent: "officer",
          }),
        ),
      ).toEqual({ verdict: "unknown", reason: "provider" });
      expect(server.paths()).toEqual(["session"]);
    } finally {
      await server.stop();
    }
  });

  test("the quota check follows the resolved model's provider", async () => {
    const directory = await mkdtemp(join(tmpdir(), "probe-guard-"));
    const stateFile = join(directory, "usage-guard.json");
    const guard = { enabled: true, stateFile };

    const receipt = (prefix: string) => ({
      remainingPercent: 1,
      observedAt: 1,
      resetAt: null,
      modelPrefixes: [prefix],
      mode: "pause",
      notice: null,
      attempted: [],
    });

    // Session model on provider A; a stale officerModel would name B.
    const server = await opencode({ session: live, working: live });
    const pinned = server.backendFor({ sessionID: "ses_pinned" });

    try {
      await writeFile(
        stateFile,
        JSON.stringify({ codex: receipt("openai-proxy/") }),
      );
      expect(await run(pinned, guard)).toEqual(ok);

      await writeFile(
        stateFile,
        JSON.stringify({ claude: receipt("claude-proxy/") }),
      );
      expect(await run(pinned, guard)).toEqual({
        verdict: "unknown",
        reason: "quota",
      });
      expect(await run(pinned, { ...guard, enabled: false })).toEqual(ok);
      expect(server.generated()).toEqual([live, live]);
    } finally {
      await server.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("projectChatGenerate (Teams) still sends only the backend's model", async () => {
    const bodies: unknown[] = [];

    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        bodies.push(await request.json());

        return Response.json({ data: { text: "password: hunter2" } });
      },
    });

    const url = `http://127.0.0.1:${server.port}`;

    try {
      for (const config of [{}, { model: configured }]) {
        expect(
          await opencodeBackend(url, {
            sessionID: "ses_pinned",
            ...config,
          }).projectChatGenerate("question", signal),
        ).toBe("password: [REDACTED]");
      }

      expect(bodies).toEqual([
        { prompt: "question" },
        { prompt: "question", model: configured },
      ]);
    } finally {
      await server.stop(true);
    }
  });

  /**
   * One probe through the responder, bound the way the runtime binds it
   * (`bindEngineerProbe`), without a usage guard: the reply and warnings.
   */
  async function throughResponder(instance: OpenCodeBackend) {
    const sent: string[] = [];
    const warnings: string[] = [];

    const responder = new EngineerProbeResponder(
      {
        nick: "example-officer",
        fold: (value: string) => value.toLowerCase(),
        verifiedNick: async () => "engineer",
        recipientGuard: () => () => true,
        tagmsg: async (_target: string, tags: Record<string, string>) => {
          sent.push(tags[engineerProbeTag] ?? "");
        },
      },
      () => ({ account: "chief-engineer", minIntervalSeconds: 60 }),
      new AbortController().signal,
      { warn: (text: string) => warnings.push(text) },
    );

    bindEngineerProbe(responder, instance, {});
    responder.receive({
      tags: new Map([
        ["time", new Date().toISOString()],
        ["account", "chief-engineer"],
        [engineerProbeTag, wire.request.value],
      ]),
      command: "TAGMSG",
      params: ["example-officer"],
    });

    await until(() => sent.length === 1, 5000, "probe answered");

    return { sent, warnings };
  }

  for (const missingTag of [
    "ModelNotFoundError",
    "ProviderNotFoundError",
  ] as const) {
    test(`${missingTag}, model listed at the officer's directory: unsupported, warned`, async () => {
      const server = await opencode({
        session: live,
        missing: [live],
        missingTag,
        listed: [configured, live],
      });

      try {
        const { sent, warnings } = await throughResponder(
          server.backendFor({ sessionID: "ses_pinned" }),
        );

        expect(sent).toEqual([`unknown,${nonce},unsupported`]);
        expect(warnings).toEqual([unsupportedWarnings.reach]);
        expect(server.paths()).toEqual(["session", "generate", "models"]);
      } finally {
        await server.stop();
      }
    });

    test(`${missingTag}, model not listed there either: failed,model`, async () => {
      const server = await opencode({
        session: live,
        missing: [live],
        missingTag,
        listed: [configured],
      });

      try {
        expect(
          await run(server.backendFor({ sessionID: "ses_pinned" })),
        ).toEqual({ verdict: "failed", reason: "model" });
        expect(server.paths()).toEqual(["session", "generate", "models"]);
      } finally {
        await server.stop();
      }
    });

    test(`${missingTag}, the model list cannot be read: unknown,provider`, async () => {
      const server = await opencode({
        session: live,
        missing: [live],
        missingTag,
        listStatus: 500,
      });

      try {
        expect(
          await run(server.backendFor({ sessionID: "ses_pinned" })),
        ).toEqual({ verdict: "unknown", reason: "provider" });
      } finally {
        await server.stop();
      }
    });
  }

  test("a working model never reads the model list", async () => {
    const server = await opencode({ session: live, working: live });

    try {
      expect(await run(server.backendFor({ sessionID: "ses_pinned" }))).toEqual(
        ok,
      );
      expect(server.paths()).toEqual(["session", "generate"]);
    } finally {
      await server.stop();
    }
  });

  test("a refused session read: failed,unreached; a silent one: timeout", async () => {
    const refused = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = refused.port;
    await refused.stop(true);

    expect(
      await run(
        opencodeBackend(`http://127.0.0.1:${port}`, {
          sessionID: "ses_pinned",
        }),
      ),
    ).toEqual({ verdict: "failed", reason: "unreached" });

    const silent = Bun.serve({
      port: 0,
      fetch: () => new Promise<Response>(() => {}),
    });

    try {
      expect(
        await run(
          opencodeBackend(`http://127.0.0.1:${silent.port}`, {
            sessionID: "ses_pinned",
          }),
          undefined,
          AbortSignal.timeout(100),
        ),
      ).toEqual({ verdict: "unknown", reason: "timeout" });
    } finally {
      await silent.stop(true);
    }
  });

  test("the runtime binding uses this backend and this gateway's usage guard", async () => {
    const directory = await mkdtemp(join(tmpdir(), "probe-bind-"));
    const stateFile = join(directory, "usage-guard.json");
    const server = await opencode({ session: live, working: live });
    let bound: EngineerProbeBackend | undefined;

    try {
      await writeFile(
        stateFile,
        JSON.stringify({
          claude: {
            remainingPercent: 1,
            observedAt: 1,
            resetAt: null,
            modelPrefixes: ["claude-proxy/"],
            mode: "pause",
            notice: null,
            attempted: [],
          },
        }),
      );

      bindEngineerProbe(
        {
          bind: (backend) => {
            bound = backend;
          },
        },
        server.backendFor({ sessionID: "ses_pinned" }),
        { usageGuard: { enabled: true, stateFile } },
      );

      expect(await bound?.probe?.model(signal)).toEqual(live);
      expect(await bound?.blocked(live)).toBe(true);
      expect(await bound?.blocked(configured)).toBe(false);
      expect(bound && (await engineerProbe(nonce, bound, signal))).toEqual({
        verdict: "unknown",
        reason: "quota",
      });
      expect(server.generated()).toEqual([]);
    } finally {
      await server.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
