import { Effect } from "effect";
import type { Logger } from "pino";
import type { AgentBackend } from "../backends/backend";

export const release = (log: Logger, name: string, close: () => unknown) =>
  Effect.promise(async () => {
    try {
      await close();
    } catch {
      log.warn(`${name} cleanup failed`);
    }
  });

/** One idempotent close owner, shared by reload retirement and shutdown. */
export function ownedBackend(backend: AgentBackend) {
  let closing: Promise<void> | undefined;

  return {
    backend,
    close: () => (closing ??= Promise.resolve().then(() => backend.close())),
  };
}
