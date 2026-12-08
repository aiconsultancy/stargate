import { setTimeout as delay } from "node:timers/promises";
import type { BackendConfig } from "../backends/config";
import type { TurnProgress } from "../shared/turn-progress";
import type {
  GatewayTransport,
  IrcTurnStatus,
  TransportDelivery,
} from "./ports";
import type { Job } from "./store-types";

type TurnFeedbackOptions = {
  backend: BackendConfig;
  transport: GatewayTransport["name"];
  job: Pick<
    Job,
    | "channel"
    | "thread"
    | "deferDelivery"
    | "fleet"
    | "sender"
    | "slackReaction"
  >;
  signal: AbortSignal;
  delivery: TransportDelivery;
  allowed: () => boolean;
  mode: IrcTurnStatus | undefined;
  request: string | undefined;
  saveProgress: (progress: TurnProgress) => void;
};

/** Owns temporary progress feedback for one running turn. */
export function startTurnFeedback(input: TurnFeedbackOptions) {
  const { backend, job, signal, delivery, allowed, mode } = input;
  const typing = new AbortController();

  const noticeAfter =
    backend.type === "opencode" &&
    input.transport !== "irc" &&
    !job.deferDelivery &&
    !job.fleet &&
    !job.sender &&
    !job.slackReaction
      ? backend.quotaNoticeAfterMs
      : undefined;

  const notice =
    noticeAfter === undefined
      ? undefined
      : new QuotaNotice({
          afterMs: noticeAfter,
          signal,
          publish: async (text, noticeSignal) => {
            const permitted = () => !noticeSignal.aborted && allowed();

            if (permitted()) {
              await delivery.post(job.channel, job.thread, text, undefined, {
                allowed: permitted,
              });
            }
          },
        });

  const observes =
    !job.deferDelivery &&
    ((mode === "notice" && backend.type === "opencode") || mode === "live");

  let latest: TurnProgress | undefined;
  const read = () => latest;

  const working = job.deferDelivery
    ? undefined
    : delivery
        .working?.(
          job.channel,
          job.thread,
          AbortSignal.any([signal, typing.signal]),
          allowed,
          mode,
          observes ? read : undefined,
          input.request,
        )
        .catch(() => {});

  return {
    observes,
    read,
    report:
      observes || notice
        ? (update: TurnProgress) => {
            notice?.observe(update);

            if (
              !observes ||
              (mode !== "live" &&
                (update.stage === "retry" || update.disconnected))
            ) {
              return;
            }

            // Backend completion can precede confirmed delivery.
            if (update.stage !== "completed") {
              latest = update;
            }

            if (mode === "live") {
              input.saveProgress(update);
            }
          }
        : undefined,
    stopNotice: () => notice?.stop(),
    async close() {
      notice?.stop();
      typing.abort();
      await working;
    },
  };
}

type QuotaNoticeOptions = {
  afterMs: number;
  signal: AbortSignal;
  publish: (text: string, signal: AbortSignal) => Promise<unknown>;
};

/** At most one notice for a running chat request, using only recent owned progress. */
export class QuotaNotice {
  private readonly ended = new AbortController();
  private readonly signal: AbortSignal;
  private retry: TurnProgress["quotaRetry"];
  private waitingSince: number | undefined;
  private pending: Promise<void> | undefined;
  private published = false;

  public constructor(private readonly options: QuotaNoticeOptions) {
    this.signal = AbortSignal.any([options.signal, this.ended.signal]);
  }

  public observe(progress: TurnProgress) {
    this.retry = progress.disconnected ? undefined : progress.quotaRetry;

    if (!this.retry) {
      this.waitingSince = undefined;

      return;
    }

    this.waitingSince ??= progress.observedAt;

    if (this.pending || this.published || this.signal.aborted) {
      return;
    }

    this.pending = this.sendWhenDue().finally(() => {
      this.pending = undefined;
    });
  }

  public stop() {
    this.ended.abort();
  }

  private async sendWhenDue() {
    try {
      while (this.waitingSince !== undefined && !this.signal.aborted) {
        const wait = this.waitingSince + this.options.afterMs - Date.now();

        if (wait <= 0) {
          break;
        }

        await delay(wait, undefined, { signal: this.signal });
      }

      if (!this.retry || this.signal.aborted) {
        return;
      }

      const retryDate = new Date(this.retry.at ?? Number.NaN);
      const retryAt = retryDate.getTime();

      if (retryAt > 0 && retryAt <= Date.now()) {
        return;
      }

      const next =
        Number.isFinite(retryAt) && retryAt > 0
          ? ` My next retry is scheduled for ${retryDate.toISOString().slice(0, 19).replace("T", " ")} UTC.`
          : " I'm waiting to retry.";

      this.published = true;
      await this.options.publish(
        `My model has reached a usage limit.${next}`,
        this.signal,
      );
    } catch {
      // Delivery is best effort. A failed or uncertain send must not replay the turn.
    }
  }
}
