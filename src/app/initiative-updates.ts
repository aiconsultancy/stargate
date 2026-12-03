import { setTimeout as delay } from "node:timers/promises";
import { Cron } from "croner";
import {
  DispatchApiError,
  type SubspaceApi,
} from "../coordination/fleet/dispatch/api";
import type { Store } from "../gateway/store";
import type { Logger } from "pino";

const retryMs = 30_000;
const scopeRetryMs = 15 * 60_000;

export function startInitiativeUpdates({
  api,
  records,
  key,
  fleet,
  socket,
  timezone,
  log,
  now,
  allowed,
}: {
  api: SubspaceApi;
  records: Store["initiativeUpdates"];
  key: string;
  fleet: string;
  socket: string;
  timezone: string;
  log: Logger;
  now: () => number;
  allowed: () => boolean;
}) {
  const schedule = new Cron("30 8 * * *", {
    timezone,
    mode: "5-part",
    paused: true,
  });

  const calendar = new Intl.DateTimeFormat("sv-SE", {
    timeZone: timezone,
    dateStyle: "short",
  });

  const stream = JSON.stringify([key, fleet, socket, timezone]);

  return {
    key,
    log,
    async run(signal: AbortSignal) {
      let nextCheck = 0;
      const at = now();
      const last = schedule.previousRuns(1, new Date(at + 1))[0];

      if (!last) {
        return;
      }

      const initial =
        calendar.format(last) === calendar.format(at)
          ? schedule.previousRuns(1, last)[0]
          : last;

      if (!initial) {
        return;
      }

      records.start(stream, initial.getTime());

      while (!signal.aborted && allowed()) {
        const time = now();
        const through = new Date(records.checkedThrough(stream));
        const due = schedule.nextRun(through);

        if (due && due.getTime() <= time && nextCheck <= time) {
          const check = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);

          try {
            const roster = await api.fleet(fleet, check);

            const items = await api.initiativeDailyUpdateActivity(
              roster.id,
              through,
              due,
              check,
            );

            signal.throwIfAborted();

            if (!allowed()) {
              return;
            }

            records.checked(
              stream,
              due.getTime(),
              items
                .filter(({ evidence }) => evidence.length > 0)
                .map((item) => ({
                  initiativeId: item.initiativeId,
                  reportDate: calendar.format(due),
                  windowStart: through.toISOString(),
                  windowEnd: due.toISOString(),
                })),
            );
            nextCheck = 0;
          } catch {
            if (!signal.aborted && nextCheck === 0) {
              log.warn("Initiative activity could not be checked");
            }

            nextCheck = time + retryMs;
          }
        }

        const pending = records.ready(stream, time);

        if (pending && allowed() && !signal.aborted) {
          const write = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);

          try {
            await api.publishInitiativeDailyUpdate(
              pending.initiativeId,
              pending.reportDate,
              {
                from: pending.windowStart,
                through: pending.windowEnd,
                timeZone: timezone,
              },
              write,
            );
            records.remove(stream, pending);
          } catch (error) {
            if (signal.aborted) {
              return;
            }

            const status =
              error instanceof DispatchApiError ? error.status : undefined;

            if (status === 400 || status === 409) {
              log.warn(
                {
                  status,
                  initiative: pending.initiativeId,
                  date: pending.reportDate,
                },
                "Initiative update refused",
              );
              records.remove(stream, pending);
            } else {
              if (pending.nextAttempt === 0) {
                log.warn(
                  {
                    status,
                    initiative: pending.initiativeId,
                    date: pending.reportDate,
                  },
                  "Initiative update will retry",
                );
              }

              const retryAfter =
                status === 401 || status === 403 || status === 404
                  ? scopeRetryMs
                  : retryMs;

              records.retry(stream, pending, time + retryAfter);
            }
          }
        }

        const nextDue = schedule
          .nextRun(new Date(records.checkedThrough(stream)))
          ?.getTime();

        const wait = pending
          ? 1000
          : Math.max(
              1000,
              Math.min(60_000, Math.max(nextDue ?? time, nextCheck) - time),
            );

        await delay(wait, undefined, { signal }).catch(() => {});
      }
    },
  };
}
