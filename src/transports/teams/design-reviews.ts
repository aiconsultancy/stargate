import type { Database } from "bun:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Result, Schema } from "effect";
import { settingsUUID } from "../../config/settings-schema";
import { checkServiceSocket } from "../../lib/unix-socket";
import type { TeamsActivity } from "./activity";
import { type OutgoingActivity, isDefiniteRefusal } from "./connector";
import { inlineScreenshot, screenshotActivity } from "./images";
import { extractText, quotedReplies } from "./teams";

const shortText = Schema.String.check(Schema.isBetweenCodePoints(1, 200));
const decisionReference = /D-[0-9]{5,19}-[A-Z][A-Z0-9]{1,4}/iu;

const reviewSchema = Schema.Struct({
  projectId: settingsUUID,
  decisionId: settingsUUID,
  decisionVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  identifier: Schema.String.check(
    Schema.isPattern(/^D-[0-9]{5,19}-[A-Z][A-Z0-9]{1,4}$/u),
  ),
  issue: shortText,
  documentId: settingsUUID,
  document: shortText,
  designRevision: Schema.Int.check(Schema.isGreaterThan(0)),
  previewUrl: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxCodePoints(2048))),
  ),
});

const reviewList = Schema.Struct({
  items: Schema.Array(reviewSchema).check(Schema.isMaxLength(4)),
  nextOffset: Schema.optional(
    Schema.NullOr(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
    ),
  ),
});

const evidenceSchema = Schema.Struct({
  screenshots: Schema.Array(
    Schema.Struct({
      mime: Schema.Literals([
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
      ]),
      base64: Schema.String.check(Schema.isBetweenCodePoints(4, 13_981_016)),
    }),
  )
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(4)),
});

type Review = typeof reviewSchema.Type;

type Prompt = {
  message: string;
  sentAt: number;
  completedAt: number | null;
} & Pick<
  Review,
  | "projectId"
  | "decisionId"
  | "decisionVersion"
  | "documentId"
  | "designRevision"
>;

type Options = {
  fleetId: string;
  tenant: string;
  conversation: string;
  relaySocket: string;
  previewHost?: string | undefined;
};

type Send = (activity: OutgoingActivity) => Promise<string | null | undefined>;

type Group = { service: string; user: string };

type PendingReply = {
  message: string;
  user: string;
  payload: string;
  expires: number;
};

type EarlyReply = {
  message: string;
  replyTo: string;
  user: string;
  outcome?: "waiting" | "duplicate";
};

const sevenDaysMs = 7 * 86_400_000;

export function designAnswer(text: string) {
  const answer = text.trim();

  if (/^approve$/iu.test(answer)) {
    return { optionId: "approve-design", revisionNotes: null };
  }

  const notes = /^request changes:[ \t]*([\s\S]+)$/iu.exec(answer)?.[1]?.trim();

  return notes && notes.length <= 2000 && !notes.includes("\0")
    ? { optionId: "request-changes", revisionNotes: notes }
    : undefined;
}

export function referencedDesignAnswer(text: string) {
  const match = new RegExp(
    `^(approve|request changes) (${decisionReference.source}) v([1-9][0-9]{0,9})(:[ \\t]*[\\s\\S]+)?$`,
    "iu",
  ).exec(text.trim());

  if (!match?.[1] || !match[2] || !match[3]) {
    return;
  }

  const choice = designAnswer(`${match[1]}${match[4] ?? ""}`);

  return (
    choice && {
      identifier: match[2].toUpperCase(),
      version: Number(match[3]),
      choice,
    }
  );
}

function previewLink(
  value: string | null | undefined,
  host: string | undefined,
) {
  if (!value || !host) {
    return;
  }

  try {
    const url = new URL(value);

    if (
      url.protocol === "https:" &&
      url.host === host &&
      !url.username &&
      !url.password
    ) {
      return `[Open mock-up](${url.href.replaceAll("(", "%28").replaceAll(")", "%29")})`;
    }
  } catch {
    return;
  }

  return;
}

export class TeamsDesignReviews {
  private nextPoll = 0;
  private offset = 0;
  private openingPost:
    | { settled: Promise<void>; earlyReplies: EarlyReply[] }
    | undefined;
  private readonly replying = new Set<string>();

  public constructor(
    private readonly db: Database,
    private readonly options: Options,
    private readonly clock = Date.now,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS design_review_prompts (
      decisionId TEXT NOT NULL, decisionVersion INTEGER NOT NULL, projectId TEXT NOT NULL,
      documentId TEXT NOT NULL, designRevision INTEGER NOT NULL, conversation TEXT NOT NULL, identifier TEXT NOT NULL,
      sentAt INTEGER NOT NULL, message TEXT, sentCount INTEGER NOT NULL DEFAULT 0,
      inFlight INTEGER NOT NULL DEFAULT 0, completedAt INTEGER,
      PRIMARY KEY (conversation, decisionId, decisionVersion),
      UNIQUE (conversation, message)
    ); CREATE TABLE IF NOT EXISTS design_review_replies (
      conversation TEXT NOT NULL, message TEXT NOT NULL, user TEXT NOT NULL, payload TEXT NOT NULL,
      expires INTEGER NOT NULL, complete INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conversation, message)
    ); CREATE TABLE IF NOT EXISTS design_review_groups (
      conversation TEXT PRIMARY KEY, service TEXT NOT NULL, user TEXT NOT NULL
    )`);
  }

  public rememberGroup(activity: TeamsActivity, user: string) {
    if (
      activity.conversation.conversationType === "groupChat" &&
      activity.conversation.id === this.options.conversation &&
      !activity.channelData?.channel?.id
    ) {
      this.db
        .query(`INSERT INTO design_review_groups VALUES(?,?,?) ON CONFLICT(conversation) DO UPDATE
        SET service=excluded.service,user=excluded.user`)
        .run(activity.conversation.id, activity.serviceUrl, user);
    }
  }

  public group(): Group | null {
    return this.db
      .query<Group, [string]>(
        `SELECT service,user FROM design_review_groups WHERE conversation=?`,
      )
      .get(this.options.conversation);
  }

  public async run(
    ready: () => boolean,
    allowed: (user: string) => boolean,
    send: Send,
    signal: AbortSignal,
    log: (message: string) => void,
  ) {
    while (!signal.aborted) {
      if (ready()) {
        await this.poll(send, signal, log).catch(() => {
          log("Teams design review polling unavailable");
        });
        await this.retryReplies(allowed, signal).catch(() => {
          log("Teams design reply retry unavailable");
        });
      }

      await delay(30_000, undefined, { signal }).catch(() => {});
    }
  }

  private async request(resource: string, signal: AbortSignal, body?: unknown) {
    checkServiceSocket(this.options.relaySocket);
    const { fleetId, relaySocket } = this.options;

    const options: RequestInit & { unix: string } = {
      unix: relaySocket,
      redirect: "error",
      method: body === undefined ? "GET" : "POST",
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    };

    if (body !== undefined) {
      options.headers = { "content-type": "application/json" };
      options.body = JSON.stringify(body);
    }

    return fetch(
      `http://localhost/api/v1/fleets/${fleetId}/${resource}`,
      options,
    );
  }

  public async poll(
    send: Send,
    signal: AbortSignal,
    log: (message: string) => void = () => {},
  ) {
    const now = this.clock();

    if (this.nextPoll > now) {
      return;
    }

    this.nextPoll = now + 30_000;

    const response = await this.request(
      `teams-design-requests?offset=${this.offset}`,
      signal,
    );

    if (!response.ok) {
      throw new Error("Teams design review feed is unavailable");
    }

    const result = Schema.decodeUnknownResult(reviewList)(
      await response.json(),
    );

    if (Result.isFailure(result)) {
      throw new Error("Teams design review feed did not match its contract");
    }

    this.offset = result.success.nextOffset ?? 0;

    for (const review of result.success.items) {
      try {
        await this.post(review, now, send, signal);
      } catch {
        signal.throwIfAborted();
        log("Teams design request delivery unavailable");
      }
    }
  }

  private async post(
    review: Review,
    now: number,
    send: Send,
    signal: AbortSignal,
  ) {
    const { conversation, previewHost } = this.options;

    const key = [
      conversation,
      review.decisionId,
      review.decisionVersion,
    ] as const;

    const delivery = this.db
      .query<
        {
          message: string | null;
          sentCount: number;
          inFlight: number;
          completedAt: number | null;
        },
        [string, string, number]
      >(`SELECT message, sentCount, inFlight, completedAt FROM design_review_prompts
      WHERE conversation=? AND decisionId=? AND decisionVersion=?`)
      .get(...key);

    if (delivery?.inFlight || delivery?.completedAt) {
      return;
    }

    const response = await this.request(
      `teams-design-requests/${review.decisionId}/evidence?version=${review.decisionVersion}`,
      signal,
    );

    if (response.status === 404) {
      return;
    }

    if (!response.ok) {
      throw new Error("Teams design evidence is unavailable");
    }

    const result = Schema.decodeUnknownResult(evidenceSchema)(
      await response.json(),
    );

    if (Result.isFailure(result)) {
      throw new Error("Teams design evidence did not match its contract");
    }

    const images = [];

    for (const { base64, mime } of result.success.screenshots) {
      images.push(
        await inlineScreenshot(
          {
            name: "design-screenshot",
            mime,
            data: Buffer.from(base64, "base64"),
          },
          signal,
        ),
      );
    }

    this.db
      .query(`INSERT OR IGNORE INTO design_review_prompts
      (decisionId, decisionVersion, projectId, documentId, designRevision, conversation, sentAt, identifier)
      VALUES(?,?,?,?,?,?,?,?)`)
      .run(
        review.decisionId,
        review.decisionVersion,
        review.projectId,
        review.documentId,
        review.designRevision,
        conversation,
        now,
        review.identifier,
      );

    const caption = [
      `Design approval: ${review.issue} · ${review.document} revision ${review.designRevision}`,
      `Decision ${review.identifier}, version ${review.decisionVersion}.`,
      previewLink(review.previewUrl, previewHost),
      `Review all ${images.length} attached screenshot${images.length === 1 ? "" : "s"} before answering.`,
      "Reply to this message with **Approve** or **Request changes: ...**.",
      `If you cannot reply to the message, type **Approve ${review.identifier} v${review.decisionVersion}** or **Request changes ${review.identifier} v${review.decisionVersion}: ...**.`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let message = delivery?.message ?? undefined;

    const mark = this.db.query(
      `UPDATE design_review_prompts SET inFlight=? WHERE conversation=? AND decisionId=? AND decisionVersion=?`,
    );

    const delivered = this.db
      .query(`UPDATE design_review_prompts SET inFlight=0, message=?, sentCount=?, completedAt=?
      WHERE conversation=? AND decisionId=? AND decisionVersion=?`);

    for (const [index, image] of images.entries()) {
      if (index < (delivery?.sentCount ?? 0)) {
        continue;
      }

      const activity = screenshotActivity(
        image,
        index === 0 ? caption : "",
        message,
      );

      mark.run(1, ...key);

      const initial = message ? undefined : Promise.withResolvers<void>();
      const earlyReplies: EarlyReply[] = [];

      if (initial) {
        this.openingPost = { settled: initial.promise, earlyReplies };
      }

      try {
        const receipt = await send(activity);

        if (receipt === null) {
          mark.run(0, ...key);

          return;
        }

        if (!receipt) {
          return;
        }

        // Save early matches before the receipt can make the review answerable.
        for (const early of earlyReplies) {
          if (early.replyTo === receipt) {
            early.outcome = this.dismissReply(
              early.message,
              early.user,
              "waiting",
            );
          }
        }

        message ??= receipt;
        delivered.run(
          message,
          index + 1,
          index + 1 === images.length ? this.clock() : null,
          ...key,
        );
      } catch (error) {
        if (isDefiniteRefusal(error)) {
          mark.run(0, ...key);
        }

        throw error;
      } finally {
        if (initial) {
          initial.resolve();
          this.openingPost = undefined;
        }
      }
    }
  }

  // Called only for an authenticated platform activity whose human and chat have been checked.
  public async answer(
    activity: TeamsActivity,
    user: string,
    signal: AbortSignal,
  ) {
    const { conversation, tenant } = this.options;

    if (activity.conversation.id !== conversation) {
      return;
    }

    const quote = quotedReplies(activity.text, activity.entities);
    const text = extractText({ ...activity, text: quote.body });
    const referenced = referencedDesignAnswer(text);
    const choice = referenced?.choice ?? designAnswer(text);

    if (!choice) {
      return;
    }

    const select = `SELECT projectId, decisionId, decisionVersion, documentId, designRevision, message, sentAt, completedAt
      FROM design_review_prompts WHERE conversation=? AND message IS NOT NULL`;

    const prompt = referenced
      ? this.db
          .query<Prompt, [string, string, number]>(
            `${select} AND identifier=? AND decisionVersion=?`,
          )
          .get(conversation, referenced.identifier, referenced.version)
      : activity.replyToId
        ? this.db
            .query<Prompt, [string, string]>(`${select} AND message=?`)
            .get(conversation, activity.replyToId)
        : null;

    if (!prompt) {
      if (referenced) {
        return this.dismissReply(activity.id, user, "stale");
      }

      // Teams can deliver the first post before returning its message ID.
      const { id, replyToId } = activity;
      const post = this.openingPost;

      if (replyToId && post) {
        const early: EarlyReply = { message: id, replyTo: replyToId, user };
        post.earlyReplies.push(early);

        return Promise.race([
          post.settled.then(() => early.outcome),
          delay(250, "retry" as const, { signal }),
        ]);
      }

      return;
    }

    const { message, sentAt, completedAt, ...target } = prompt;
    const observedAt = this.clock();

    if (sentAt < observedAt - sevenDaysMs) {
      return this.dismissReply(activity.id, user, "stale");
    }

    if (!completedAt) {
      return this.dismissReply(activity.id, user, "waiting");
    }

    const timestamp = activity.timestamp
      ? Date.parse(activity.timestamp)
      : Number.NaN;

    if (
      !Number.isFinite(timestamp) ||
      timestamp < completedAt ||
      timestamp < observedAt - 5 * 60_000 ||
      timestamp > observedAt + 30_000
    ) {
      return this.dismissReply(activity.id, user, "stale");
    }

    const payload = JSON.stringify({
      ...target,
      ...choice,
      tenantId: tenant,
      conversationId: conversation,
      approverObjectId: user,
      requestMessageId: message,
      replyMessageId: activity.id,
      observedAt: Math.floor(timestamp / 1000),
    });

    const claimed = this.db
      .query(`INSERT OR IGNORE INTO design_review_replies
      (conversation,message,user,payload,expires) VALUES(?,?,?,?,?)`)
      .run(conversation, activity.id, user, payload, observedAt + 5 * 60_000);

    return claimed.changes
      ? this.submitReply(
          {
            message: activity.id,
            user,
            payload,
            expires: observedAt + 5 * 60_000,
          },
          signal,
        )
      : "duplicate";
  }

  private dismissReply<Outcome extends "waiting" | "stale">(
    message: string,
    user: string,
    outcome: Outcome,
  ) {
    const claimed = this.db
      .query(`INSERT OR IGNORE INTO design_review_replies
      (conversation,message,user,payload,expires,complete) VALUES(?,?,?,'',?,1)`)
      .run(this.options.conversation, message, user, this.clock());

    return claimed.changes ? outcome : "duplicate";
  }

  private async retryReplies(
    allowed: (user: string) => boolean,
    signal: AbortSignal,
  ) {
    const now = this.clock();
    const { conversation } = this.options;

    this.db
      .query("DELETE FROM design_review_replies WHERE complete=1 AND expires<?")
      .run(now - sevenDaysMs);
    this.db
      .query(
        "UPDATE design_review_replies SET payload='', complete=1 WHERE complete=0 AND expires<=?",
      )
      .run(now);

    const senders = this.db
      .query<
        { user: string },
        [string]
      >(`SELECT DISTINCT user FROM design_review_replies
      WHERE conversation=? AND complete=0`)
      .all(conversation);

    const dismissSender = this.db
      .query(`UPDATE design_review_replies SET payload='', complete=1
      WHERE conversation=? AND user=? AND complete=0`);

    for (const { user } of senders) {
      if (!allowed(user)) {
        dismissSender.run(conversation, user);
      }
    }

    const pending = this.db
      .query<
        PendingReply,
        [string, number]
      >(`SELECT message,user,payload,expires
      FROM design_review_replies WHERE conversation=? AND complete=0 AND expires>? ORDER BY expires LIMIT 4`)
      .all(conversation, now);

    for (const reply of pending) {
      if (allowed(reply.user)) {
        await this.submitReply(reply, signal);
      }
    }
  }

  private async submitReply(reply: PendingReply, signal: AbortSignal) {
    if (this.replying.has(reply.message) || reply.expires <= this.clock()) {
      return "duplicate";
    }

    this.replying.add(reply.message);

    try {
      const response = await this.request(
        "teams-design-replies",
        signal,
        JSON.parse(reply.payload),
      );

      if (
        response.ok ||
        response.status === 409 ||
        (response.status < 500 && response.status !== 429)
      ) {
        this.db
          .query(
            `UPDATE design_review_replies SET complete=1,payload='' WHERE conversation=? AND message=?`,
          )
          .run(this.options.conversation, reply.message);
      }

      return response.ok
        ? "recorded"
        : response.status === 409
          ? "stale"
          : "failed";
    } catch {
      return "failed";
    } finally {
      this.replying.delete(reply.message);
    }
  }
}
