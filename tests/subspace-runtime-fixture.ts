import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { AgentBackend } from "../src/backends/backend";
import { type BackendConfig, type BotConfig, botSchema } from "../src/config";
import {
  type RuntimeDependencies,
  type SlackApp,
  serve,
} from "../src/app/runtime";
import { identity } from "./fixtures";
import {
  ENROLMENT_TOKEN,
  capturedLog,
  childDirectory,
  ownership,
  privateDirectory,
  type section,
} from "./subspace-fixture";

const env = { SUBSPACE_ENROLMENT: ENROLMENT_TOKEN };

/** A Slack bot registration for runtime tests; its backend is never started. */
export function slackBot(backend: Record<string, unknown>): BotConfig {
  return Schema.decodeUnknownSync(botSchema)({
    id: "captain-a",
    slack: {
      appId: "A123",
      appTokenEnv: "APP_TOKEN",
      botTokenEnv: "BOT_TOKEN",
    },
    access: { users: ["U123"], channels: ["C123"] },
    backend,
  });
}

export const claude = {
  type: "claude",
  directory: "/workspace",
  model: "claude-example",
  provider: { baseURL: "http://127.0.0.1:8317/v1", apiKeyEnv: "PROXY_KEY" },
};

/** The gateway, served for real with fake Slack and backends; returns how it went. */
export async function runGateway(
  cleanup: (() => unknown)[],
  subspaceAgents: ReturnType<typeof section> | undefined,
  dataDirectory?: string,
  more: Partial<Parameters<typeof serve>[0]> = {},
  overrides?: Pick<RuntimeDependencies, "backend" | "irc">,
) {
  const directory = dataDirectory ?? (await privateDirectory());
  const backends: BackendConfig[] = [];
  const fetches = { calls: 0 };
  const started = Promise.withResolvers<void>();
  const { log, lines } = capturedLog();

  const dependencies: RuntimeDependencies = {
    slack: () =>
      ({
        async identity() {
          return identity;
        },
        async start() {
          started.resolve();
        },
        async close() {},
        async post() {
          return "9.000";
        },
        async announce() {
          return "9.000";
        },
        cronUI: { async open() {}, async push() {}, async update() {} },
        crewUI: {
          async open() {
            return "V1";
          },
          async update() {},
        },
      }) satisfies SlackApp,
    backend: async (config) => {
      backends.push(config);

      return {
        async createSession() {
          return "session";
        },
        async prompt() {
          return "Answer.";
        },
        async close() {},
      } satisfies AgentBackend;
    },
    subspaceAgents: {
      env,
      ownership,
      fetch: (async (...args: Parameters<typeof fetch>) => {
        fetches.calls++;

        return fetch(...args);
      }) as typeof fetch,
    },
    ...overrides,
  };

  const controller = new AbortController();

  const running = Effect.runPromise(
    serve(
      {
        dataDirectory: directory,
        bots: [slackBot(claude)],
        ...(subspaceAgents && { subspaceAgents }),
        ...more,
      },
      log,
      controller.signal,
      dependencies,
    ),
  );

  const outcome = await Promise.race([
    started.promise.then(() => "started" as const),
    running.then(
      () => "stopped" as const,
      () => "failed" as const,
    ),
  ]);

  const stop = async () => {
    controller.abort();
    await running.catch(() => {});
  };

  cleanup.push(stop);

  return {
    outcome,
    running,
    dataDirectory: directory,
    backends,
    fetches,
    lines,
    stop,
  };
}

export async function officerSocket(name = "captain-a") {
  const sockets = await privateDirectory("sg-");

  return join(await childDirectory(sockets, name, 0o700), "a.sock");
}
