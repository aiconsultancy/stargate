import type { Logger } from "pino";
import type { AgentDispatchConfig } from "../config/composition";
import type { Incoming, Store } from "../gateway/store";
import type { SinkOutcome } from "../notifications/ingest/sink";
import {
  type Identity,
  botKey,
  isAllowedChannel,
} from "../shared/registration";
import { type ReplyChunk, replySource } from "../shared/slack-format";
import type { TeamsRegistration } from "../transports/teams/registration";

export type MorningSummaryDestination = {
  binding: string;
  send(text: string, signal: AbortSignal): Promise<SinkOutcome>;
};

export function morningSummaryDestination(
  dispatch: AgentDispatchConfig | undefined,
  transports: {
    teams: readonly TeamsRegistration[];
    slack: () => readonly {
      bot: Parameters<typeof botKey>[0];
      identity: Identity;
    }[];
    postSlack(
      registration: string,
      channel: string,
      text: string,
      signal: AbortSignal,
    ): Promise<SinkOutcome> | undefined;
  },
): MorningSummaryDestination | undefined {
  const options = dispatch?.morningSummary;

  const destination =
    typeof options === "object" ? options.destination : undefined;

  if (!destination) {
    return;
  }

  const { registration, channel, type } = destination;

  if (type === "teams") {
    const team = transports.teams.find(
      (item) => item.config.id === registration,
    );

    if (team) {
      return {
        binding: JSON.stringify([type, team.key, channel]),
        send: (text, signal) => team.morningSummary(channel, text, signal),
      };
    }

    return;
  }

  const lookup = () =>
    transports.slack().find(({ bot }) => bot.id === registration);

  const slack = lookup();

  if (!slack) {
    return;
  }

  return {
    binding: JSON.stringify([type, botKey(slack.bot, slack.identity), channel]),
    send(text, signal) {
      const current = lookup();

      if (signal.aborted) {
        return Promise.resolve({ state: "refused", retryable: true });
      }

      if (!current || !isAllowedChannel(current.bot, channel)) {
        return Promise.resolve({ state: "refused", retryable: false });
      }

      return (
        transports.postSlack(registration, channel, text, signal) ??
        Promise.resolve({ state: "refused", retryable: false })
      );
    },
  };
}

export async function deliverMorningSummary(
  records: Store["morningSummaries"],
  route: MorningSummaryDestination,
  source: {
    botKey: string;
    allowed(job: Pick<Incoming, "user" | "channel" | "eventId">): boolean;
  },
  log: Logger,
  signal: AbortSignal,
  now: number,
) {
  const row = records.ready(source.botKey, route.binding, now);

  if (!row || signal.aborted || !records.claim(source.botKey, row.eventId)) {
    return;
  }

  const complete = (
    state: Parameters<typeof records.complete>[2],
    nextAttempt = 0,
  ) => {
    records.complete(source.botKey, row.eventId, state, nextAttempt);
  };

  if (!source.allowed(row)) {
    complete("refused");

    return;
  }

  let text: string;

  try {
    text = replySource(JSON.parse(row.response) as ReplyChunk[]);
  } catch {
    log.warn(
      { event: row.eventId },
      "Stored morning summary could not be read",
    );
    complete("refused");

    return;
  }

  if (!text.trim()) {
    complete("refused");

    return;
  }

  const outcome = await Promise.resolve()
    .then(() =>
      route.send(text, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
    )
    .catch(() => ({ state: "unknown" }) as const);

  if (outcome.state === "refused" && outcome.retryable) {
    if (row.nextAttempt === 0) {
      log.warn(
        { event: row.eventId },
        "Morning summary is waiting for its second destination",
      );
    }

    complete("pending", now + Math.max(30_000, outcome.retryAfterMs ?? 0));

    return;
  }

  if (outcome.state !== "sent") {
    log.warn(
      { event: row.eventId, outcome: outcome.state },
      "Morning summary delivery to the second destination did not confirm",
    );
  }

  complete(outcome.state === "unknown" ? "uncertain" : outcome.state);
}
