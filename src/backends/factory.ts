import { pathToFileURL } from "node:url";
import type { AgentBackend, BackendContext } from "./backend";
import type { BackendConfig } from "./config";
import { openCodeTurnObserver } from "./opencode/activity";
import { crewActivityStarter } from "./opencode/crew-activity-source";
import { OpenCodeBackend } from "./opencode/opencode";
import { PiDurableBackend } from "./pi/pi-durable";

/** Only the built-in OpenCode adapter exposes a connected server version. */
export function openCodeServerVersion(
  backend: AgentBackend,
  signal: AbortSignal,
): Promise<string> | undefined {
  return backend instanceof OpenCodeBackend
    ? backend.serverVersion(signal)
    : undefined;
}

/** Any function can be called with any arguments; its result is unchecked. */
const callable = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === "function";

export async function createBackend(
  config: BackendConfig,
  context: BackendContext,
): Promise<AgentBackend> {
  switch (config.type) {
    case "opencode":
      return new OpenCodeBackend(
        config,
        undefined,
        context.activity && openCodeTurnObserver(context.activity),
        context.crewActivity && crewActivityStarter(context.crewActivity),
        context.log,
        context.participant,
        context.sharedPin,
      );
    case "pi-durable":
      return PiDurableBackend.open(config, context);
    case "claude": {
      // Loaded on demand: the SDK bundle is large and most bots do not use it.
      const { ClaudeBackend } = await import("./claude");

      return ClaudeBackend.open(config, context);
    }

    case "codex": {
      const { CodexBackend } = await import("./codex");

      return CodexBackend.open(config, context);
    }

    case "acp": {
      const { AcpBackend } = await import("./acp");

      return AcpBackend.open(config, context);
    }

    case "antigravity": {
      const { AntigravityBackend } = await import("./antigravity");

      return AntigravityBackend.open(config, context);
    }

    case "module": {
      const plugin: unknown = await import(pathToFileURL(config.module).href);

      if (
        typeof plugin !== "object" ||
        !plugin ||
        !("createBackend" in plugin) ||
        !callable(plugin.createBackend)
      ) {
        throw new Error(
          "Backend module must export createBackend(options, context)",
        );
      }

      const backend: unknown = await plugin.createBackend(
        config.options,
        context,
      );

      if (
        typeof backend !== "object" ||
        !backend ||
        !(
          "createSession" in backend &&
          typeof backend.createSession === "function" &&
          "prompt" in backend &&
          typeof backend.prompt === "function" &&
          "close" in backend &&
          typeof backend.close === "function"
        )
      ) {
        throw new Error("Backend module returned an invalid AgentBackend");
      }

      return backend as AgentBackend;
    }
  }
}
