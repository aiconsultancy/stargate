import { Effect, Schedule, Schema } from "effect";
import type { Logger } from "pino";
import type { SubspaceAgentsConfig } from "../config/composition";
import {
  DispatchApiError,
  SubspaceApi,
} from "../coordination/fleet/dispatch/api";
import { abortable } from "../lib/effect";

const fleetIdentifier = Schema.is(Schema.String.check(Schema.isUUID()));

/**
 * The API owns the durable schedule, revision fence and authorised snapshot.
 * The signed request contains no briefing text, chat history or agent output.
 * Each socket renews independently, including while another officer is offline.
 */
export function channelStatus(
  agents: SubspaceAgentsConfig,
  allowed: () => boolean,
  log: Logger,
  fetcher: typeof fetch = fetch,
) {
  const settings = agents.channelStatus;

  if (!settings) {
    return Effect.void;
  }

  const officers = agents.officers.toSorted(
    (a, b) => Number(a.rank === "captain") - Number(b.rank === "captain"),
  );

  return Effect.forEach(
    officers,
    ({ name, rank, socketPath }, index) => {
      if (!socketPath) {
        return Effect.void;
      }

      const api = new SubspaceApi({
        socketPath,
        timeoutMs: 15_000,
        fetch: fetcher,
      });

      const interval =
        rank === "rearAdmiral" ? settings.intervalMinutes : undefined;

      let failed = false;

      const reconcile = abortable(async (signal) => {
        if (!allowed()) {
          return;
        }

        try {
          const identity = await api.me(signal);

          if (
            identity.kind !== "agent" ||
            identity.agentRank !== rank ||
            !fleetIdentifier(identity.fleetId)
          ) {
            throw new DispatchApiError(
              undefined,
              "Unexpected channel status identity",
            );
          }

          signal.throwIfAborted();

          if (!allowed()) {
            return;
          }

          const receipt = await api.reconcileChannelStatus(
            identity.fleetId,
            interval,
            signal,
          );

          if (failed || receipt.changed) {
            log.info(
              {
                officer: name,
                rank,
                changed: receipt.changed,
                recovered: failed,
              },
              "Channel status reconciled",
            );
          }

          failed = false;
        } catch (error) {
          if (!signal.aborted && !failed) {
            const status =
              error instanceof DispatchApiError ? error.status : undefined;

            log.warn(
              { officer: name, rank, status },
              "Channel status unavailable. Retrying on the next tick",
            );
            failed = true;
          }
        }
      });

      // Stagger initial requests. Never overlap two ticks for an officer.
      return reconcile.pipe(
        Effect.repeat(Schedule.fixed("1 minute")),
        Effect.delay(index * 500),
      );
    },
    { concurrency: "unbounded", discard: true },
  );
}
