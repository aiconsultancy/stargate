import { Effect, Schedule } from "effect";
import type { Logger } from "pino";
import type { SubspaceAgentsConfig } from "../config/composition";
import { abortable } from "../lib/effect";

export type RequestInitialBriefing = (
  socket: string,
  placement: string,
) => void;

/**
 * The API owns the durable schedule, revision fence and authorised snapshot.
 * The signed request contains no briefing text, chat history or agent output.
 * Each socket renews independently, including while another officer is offline.
 */
export function channelStatus(
  agents: SubspaceAgentsConfig,
  allowed: () => boolean,
  log: Logger,
  renew?: (
    socket: string,
    signal: AbortSignal,
    allowed: () => boolean,
  ) => Promise<
    { changed: boolean; initialBriefing?: string | undefined } | undefined
  >,
  requestInitial?: RequestInitialBriefing,
) {
  const settings = agents.channelStatus;

  if (!renew || !settings) {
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

      let failed = false;

      const reconcile = abortable(async (signal) => {
        if (!allowed()) {
          return;
        }

        try {
          const receipt = await renew(socketPath, signal, allowed);

          if (!receipt) {
            return;
          }

          if (receipt.initialBriefing && allowed() && !signal.aborted) {
            requestInitial?.(socketPath, receipt.initialBriefing);
          }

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
        } catch {
          if (!signal.aborted && !failed) {
            log.warn(
              { officer: name, rank },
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
