import { Option, Schema } from "effect";
import {
  type SlackPanelContent,
  slackContent,
} from "../../shared/slack-format";
import { decisionQuestionReference } from "./decision-reference";
import type {
  SlackDecisionMessage,
  SlackDecisionRecords,
} from "./slack-decision-store";

const actionPrefix = "stargate_decision_answer_";

const actionId = Schema.String.check(
  Schema.isPattern(
    /^stargate_decision_answer_(?:reject|choice_[a-z0-9-]{1,40})$/u,
  ),
);

const reviewAgain = 20_000;
const slackId = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]{2,31}$/u));
const timestamp = Schema.String.check(Schema.isPattern(/^\d{1,16}\.\d{6}$/u));

const decodeInteraction = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("block_actions"),
    api_app_id: slackId,
    team: Schema.Struct({ id: slackId }),
    user: Schema.Struct({
      id: slackId,
      is_bot: Schema.optional(Schema.Literal(false)),
      bot_id: Schema.optional(Schema.Never),
    }),
    channel: Schema.Struct({ id: slackId }),
    container: Schema.Struct({
      type: Schema.Literal("message"),
      channel_id: slackId,
      message_ts: timestamp,
    }),
    message: Schema.Struct({ user: slackId, ts: timestamp }),
    actions: Schema.Tuple([
      Schema.Struct({
        type: Schema.Literal("button"),
        action_id: actionId,
        value: Schema.String,
      }),
    ]),
  }),
);

const candidate = Schema.decodeUnknownOption(
  Schema.Struct({
    actions: Schema.Array(Schema.Struct({ action_id: Schema.String })),
  }),
);

const Card = Schema.Struct({
  identifier: Schema.String,
  title: Schema.String,
  why: Schema.String,
  status: Schema.Literals(["proposed", "accepted", "rejected", "superseded"]),
  choices: Schema.Struct({
    options: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        label: Schema.String,
        notes: Schema.optional(Schema.Literals(["optional", "required"])),
      }),
    ),
    recommendedOptionId: Schema.String,
  }),
  selectedOptionId: Schema.NullOr(Schema.String),
  chatExpiresAt: Schema.String,
  version: Schema.Int,
});

type Card = typeof Card.Type;

type Route = { origin: URL; secret: string; links: URL | undefined };

type Answer = { status: "accepted" | "rejected"; selectedOptionId?: string };

type Context = { channel: string; thread: string; user: string };

type Permission = (job: Context) => boolean;

type SlackIdentity = { team: string; user: string };

type UpdatePanel = (
  channel: string,
  message: string,
  content: SlackPanelContent,
) => Promise<boolean | void>;

const plain = (text: string) => ({ type: "plain_text" as const, text });

const open = (card: Card, now = Date.now()) =>
  card.status === "proposed" && Date.parse(card.chatExpiresAt) > now;

function httpsUrl(value: string | undefined): URL | undefined {
  if (!value || !URL.canParse(value)) {
    return;
  }

  const url = new URL(value);

  if (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  ) {
    return url;
  }

  return undefined;
}

function configuration(env: NodeJS.ProcessEnv): Route | undefined {
  const origin = httpsUrl(env["STARGATE_SLACK_DECISION_API"]);
  const secret = env["STARGATE_SLACK_DECISION_RELAY_TOKEN"];

  if (origin?.pathname !== "/" || !secret || secret.length < 32) {
    return;
  }

  const links = httpsUrl(env["STARGATE_SLACK_DECISION_LINK_BASE"]);

  return { origin, secret, links };
}

export function slackDecisionPanel(
  card: Card,
  links?: URL,
  messageText = "",
  now = Date.now(),
): SlackPanelContent {
  const live = open(card, now);

  const choice = card.choices.options.find(
    ({ id }) => id === card.selectedOptionId,
  );

  const header = `${card.identifier} · ${card.title}`;

  const requiresNotes = card.choices.options.every(
    ({ notes }) => notes === "required",
  );

  const status =
    card.status === "proposed"
      ? live
        ? requiresNotes
          ? "Answer in Decisions"
          : "Choose an option"
        : "Chat answer window ended. This decision is still open."
      : card.status === "accepted" && choice
        ? `Accepted · ${choice.label}`
        : `Decision ${card.status}.`;

  const permalink =
    links &&
    `${links.href.replace(/\/$/u, "")}/${encodeURIComponent(card.identifier)}`;

  const fallback = permalink
    ? `Open decision: ${permalink}`
    : `Open ${card.identifier} in Subspace Decisions.`;

  const section = [
    header,
    status,
    ...(live
      ? card.choices.options.map(({ id, label, notes }, index) => {
          const recommended =
            id === card.choices.recommendedOptionId ? " · Recommended" : "";

          const needsNotes =
            notes === "required" ? " · Answer in Decisions with notes" : "";

          return `${index + 1}. ${label}${recommended}${needsNotes}`;
        })
      : []),
    ...(live && card.why ? [Array.from(card.why).slice(0, 480).join("")] : []),
    fallback,
  ].join("\n");

  const blocks: SlackPanelContent["blocks"] = [
    { type: "section", text: plain(section) },
  ];

  const context = messageText
    ? slackContent(messageText, "markdown")
    : undefined;

  const content: SlackPanelContent = {
    text: context ? section + "\n" + context.text : section,
    blocks: [...blocks, ...(context?.blocks ?? [])],
  };

  if (permalink) {
    content.blocks.push({
      type: "actions",
      block_id: `decision-link:${card.identifier}:${card.version}`,
      elements: [
        {
          type: "button",
          action_id: "stargate_decision_open",
          value: card.identifier,
          text: plain("Open decision"),
          url: permalink,
        },
      ],
    });
  }

  if (!live) {
    return content;
  }

  const options = card.choices.options.flatMap(({ id, notes }, index) =>
    notes === "required"
      ? []
      : [
          {
            type: "button" as const,
            action_id: `${actionPrefix}choice_${id}`,
            text: plain(
              id === card.choices.recommendedOptionId
                ? "Approve recommendation"
                : `Choose option ${index + 1}`,
            ),
            value: `${card.version}:choose:${id}`,
          },
        ],
  );

  options.push({
    type: "button",
    action_id: `${actionPrefix}reject`,
    text: plain("Reject"),
    value: `${card.version}:reject`,
  });

  for (let start = 0; start < options.length; start += 4) {
    content.blocks.push({
      type: "actions",
      block_id: `decision:${card.identifier}:${card.version}:${start}`,
      elements: options.slice(start, start + 4),
    });
  }

  return content;
}

class RelayFailure extends Error {
  public constructor(public readonly status: number) {
    super("Slack decision relay refused the request");
  }
}

type DecisionHandlers = {
  allowed: Permission;
  participant?: Permission | undefined;
  auditDecision?:
    | ((reference: string, outcome: "accepted" | "rejected") => void)
    | undefined;
};

export class SlackDecisionQuestions {
  private constructor(
    private readonly route: Route,
    private readonly records: SlackDecisionRecords,
    private readonly updatePanel: UpdatePanel,
    private readonly key: string,
    private readonly identity: SlackIdentity,
    private readonly handlers: DecisionHandlers,
  ) {}

  public static create(
    records: SlackDecisionRecords,
    updatePanel: UpdatePanel,
    key: string,
    identity: SlackIdentity,
    handlers: DecisionHandlers,
    env = process.env,
  ) {
    const route = configuration(env);

    return route
      ? new SlackDecisionQuestions(
          route,
          records,
          updatePanel,
          key,
          identity,
          handlers,
        )
      : undefined;
  }

  private async request(
    decision: string,
    user: string,
    signal: AbortSignal,
    reply?: {
      binding: SlackDecisionMessage;
      answer: Answer;
      version: number;
    },
  ) {
    const url = new URL(
      `/api/v1/integrations/slack/decision-questions/${encodeURIComponent(decision)}`,
      this.route.origin,
    );

    const who = { team: this.identity.team, bot: this.identity.user, user };
    let body: string | undefined;

    if (reply) {
      const { binding, answer, version } = reply;

      body = JSON.stringify({
        ...who,
        ...answer,
        version,
        channel: binding.channel,
        message: binding.message,
      });
    } else {
      url.search = new URLSearchParams(who).toString();
    }

    const response = await fetch(url, {
      method: reply ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
      headers: {
        "Content-Type": "application/json",
        "X-Subspace-Slack-Relay": this.route.secret,
      },
      ...(body !== undefined && { body }),
    });

    if (!response.ok) {
      throw new RelayFailure(response.status);
    }

    return Schema.decodeUnknownSync(Card)(await response.json());
  }

  public async prepare(job: Context, text: string, signal: AbortSignal) {
    const decision = decisionQuestionReference(text);

    if (!decision || !this.handlers.allowed(job)) {
      return;
    }

    try {
      const card = await this.request(decision, job.user, signal);

      const separator = text.trimStart().indexOf("\n");

      const messageText =
        separator === -1
          ? ""
          : text
              .trimStart()
              .slice(separator + 1)
              .trim();

      return {
        card,
        messageText,
        content: slackDecisionPanel(card, this.route.links, messageText),
      };
    } catch {
      return;
    }
  }

  public posted(
    job: Context,
    message: string,
    card: Card,
    messageText: string,
  ) {
    if (card.status === "proposed") {
      this.records.save({
        botKey: this.key,
        channel: job.channel,
        thread: job.thread,
        user: job.user,
        message,
        decision: card.identifier,
        messageText,
        version: card.version,
        checkAfter: Math.min(
          Date.now() + reviewAgain,
          Date.parse(card.chatExpiresAt),
        ),
      });
    }
  }

  private async update(binding: SlackDecisionMessage, card: Card) {
    if (!this.handlers.allowed(binding)) {
      this.records.forget(binding);

      return;
    }

    const now = Date.now();

    const content = slackDecisionPanel(
      card,
      this.route.links,
      binding.messageText,
      now,
    );

    const updated = await this.updatePanel(
      binding.channel,
      binding.message,
      content,
    );

    if (updated === false || !open(card, now)) {
      this.records.forget(binding);
    } else {
      this.posted(binding, binding.message, card, binding.messageText);
    }
  }

  public async poll(signal: AbortSignal) {
    for (const binding of this.records.due(this.key, Date.now())) {
      if (signal.aborted) {
        return;
      }

      if (!this.handlers.allowed(binding)) {
        this.records.forget(binding);
        continue;
      }

      try {
        const card = await this.request(binding.decision, binding.user, signal);

        if (!open(card) || card.version !== binding.version) {
          await this.update(binding, card);
        } else {
          this.posted(binding, binding.message, card, binding.messageText);
        }
      } catch (error) {
        if (
          error instanceof RelayFailure &&
          [403, 404].includes(error.status)
        ) {
          this.records.forget(binding);
        } else {
          this.records.save({
            ...binding,
            checkAfter: Date.now() + reviewAgain,
          });
        }
      }
    }
  }

  public async interactive(
    raw: unknown,
    ack: () => Promise<void>,
    appId: string,
    active: () => boolean,
  ) {
    const actions = candidate(raw);

    if (
      Option.isNone(actions) ||
      !actions.value.actions.some((action) =>
        action.action_id.startsWith(actionPrefix),
      )
    ) {
      return false;
    }

    await ack();

    const read = decodeInteraction(raw);

    if (Option.isNone(read) || !active()) {
      return true;
    }

    const event = read.value;

    if (
      event.api_app_id !== appId ||
      event.team.id !== this.identity.team ||
      event.message.user !== this.identity.user ||
      event.container.channel_id !== event.channel.id ||
      event.container.message_ts !== event.message.ts
    ) {
      return true;
    }

    const binding = this.records.find(
      this.key,
      event.channel.id,
      event.message.ts,
    );

    const value =
      /^(\d{1,10}):(?:(reject)|choose:([a-z0-9][a-z0-9-]{0,39}))$/u.exec(
        event.actions[0].value,
      );

    if (
      !binding ||
      (binding.user !== event.user.id &&
        !this.handlers.participant?.({ ...binding, user: event.user.id })) ||
      !this.handlers.allowed(binding) ||
      !value ||
      Number(value[1]) !== binding.version
    ) {
      return true;
    }

    const option = value[3];

    const expectedAction = option
      ? `${actionPrefix}choice_${option}`
      : `${actionPrefix}reject`;

    if (event.actions[0].action_id !== expectedAction) {
      return true;
    }

    const answer: Answer = option
      ? { status: "accepted", selectedOptionId: option }
      : { status: "rejected" };

    const signal = AbortSignal.timeout(7000);

    try {
      // The decision API evaluates the authenticated Slack clicker, not the
      // Person on whose behalf the card was posted.
      const card = await this.request(binding.decision, event.user.id, signal, {
        binding,
        answer,
        version: binding.version,
      });

      if (
        card.identifier === binding.decision &&
        card.version > binding.version &&
        card.status === answer.status
      ) {
        this.handlers.auditDecision?.(card.identifier, answer.status);
      }

      if (active()) {
        await this.update(binding, card);
      }
    } catch (error) {
      // A stale Slack control can still be clicked after an option starts requiring notes.
      // Refresh only the display after a conflict. An answer is never retried.
      if (error instanceof RelayFailure && error.status === 409 && active()) {
        try {
          const current = await this.request(
            binding.decision,
            binding.user,
            signal,
          );

          if (active()) {
            await this.update(binding, current);
          }

          return true;
        } catch {
          // A failed refresh is retried by the next poll.
        }
      }

      this.records.save({ ...binding, checkAfter: Date.now() });
    }

    return true;
  }
}
