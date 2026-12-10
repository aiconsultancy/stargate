import type { Database } from "bun:sqlite";
import { ConnectorError, type OutgoingActivity } from "./connector";
import { TEAMS_SAFE_MESSAGE_BYTES } from "./teams";

export const designCardFeedback = {
  recorded: "Your decision is recorded in Subspace.",
  received:
    "Your response was received. Check the decision in Subspace for the result.",
  stale:
    "This card no longer matches an open proposal. Check the current decision in Subspace.",
  waiting: "Teams is still confirming delivery. Wait a moment and try again.",
  useText:
    "Use the versioned Approve or Request changes command shown with the screenshots.",
  useTracker:
    "Teams could not verify this card's message. Open the decision in your tracker to respond.",
  notesRequired:
    "Enter feedback of up to 2,000 characters, then select Request changes.",
  duplicate:
    "This action has already been received. Check the decision in Subspace.",
  failed:
    "The result could not be confirmed. Check the decision in Subspace before trying again.",
};

type CardReview = {
  issue: string;
  document: string;
  designRevision: number;
  identifier: string;
  decisionVersion: number;
  previewUrl?: string | null | undefined;
};

export function previewLink(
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

export function approvalCard(
  review: CardReview,
  reviewToken: string,
  previewHost: string | undefined,
  screenshots: readonly string[],
): OutgoingActivity {
  const action = (
    title: string,
    verb: string,
    associatedInputs: "auto" | "none",
  ) => ({
    type: "Action.Execute",
    title,
    verb,
    associatedInputs,
    data: { reviewToken },
  });

  const preview = previewLink(review.previewUrl, previewHost);
  const reference = `${review.identifier} v${review.decisionVersion}`;
  const textReply = `Text reply: **Approve ${reference}** or **Request changes ${reference}: …**`;

  const activity: OutgoingActivity = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          type: "AdaptiveCard",
          version: "1.5",
          fallbackText: `Review ${review.document} revision ${review.designRevision} in your tracker. ${textReply}`,
          body: [
            {
              type: "TextBlock",
              text: `Review ${review.issue} design`,
              weight: "Bolder",
              size: "Medium",
              wrap: true,
            },
            {
              type: "TextBlock",
              text: `${review.document} revision ${review.designRevision} · Decision ${review.identifier} v${review.decisionVersion}`,
              isSubtle: true,
              spacing: "Small",
              wrap: true,
            },
            ...(preview
              ? [{ type: "TextBlock", text: preview, wrap: true }]
              : []),
            ...screenshots.map((url, index) => ({
              type: "Image",
              size: "Auto",
              url,
              altText: `Design screenshot ${index + 1} of ${screenshots.length}`,
            })),
            ...(screenshots.length === 0
              ? [
                  {
                    type: "TextBlock",
                    text: "Review the screenshots in this chat.",
                    wrap: true,
                  },
                ]
              : []),
            {
              type: "TextBlock",
              id: "design-text-reply",
              text: textReply,
              wrap: true,
              isSubtle: true,
              size: "Small",
            },
          ],
          actions: [
            action("Approve", "approveDesign", "none"),
            {
              type: "Action.ShowCard",
              title: "Request changes",
              card: {
                type: "AdaptiveCard",
                body: [
                  {
                    type: "Input.Text",
                    id: "revisionNotes",
                    label: "What needs to change?",
                    isMultiline: true,
                    isRequired: true,
                    maxLength: 2000,
                    errorMessage: "Enter the changes you want before sending.",
                  },
                ],
                actions: [
                  action("Send feedback", "requestDesignChanges", "auto"),
                ],
              },
            },
          ],
        },
      },
    ],
  };

  if (activityBytes(activity) > TEAMS_SAFE_MESSAGE_BYTES) {
    throw new Error("Teams design approval card is too large");
  }

  return activity;
}

function activityBytes(activity: OutgoingActivity) {
  const json = JSON.stringify(activity);

  return Math.max(Buffer.byteLength(json), json.length * 2);
}

export function screenshotByteBudget(
  review: CardReview,
  previewHost: string | undefined,
  count: number,
) {
  const base = approvalCard(
    review,
    "00000000-0000-0000-0000-000000000000",
    previewHost,
    Array.from({ length: count }, () => "data:image/jpeg;base64,"),
  );

  // Leave room for Connector metadata. Each three image bytes use eight UTF-16 bytes.
  return (
    Math.floor(
      (TEAMS_SAFE_MESSAGE_BYTES - 4000 - activityBytes(base)) / (8 * count),
    ) * 3
  );
}

export type DesignCardKey = readonly [
  conversation: string,
  decisionId: string,
  version: number,
];

export type SendDesignActivity = (
  activity: OutgoingActivity,
  replaceActivityId?: string,
) => Promise<string | null | undefined>;

export class DesignCardUpdates {
  public constructor(private readonly db: Database) {
    db.run(`CREATE TABLE IF NOT EXISTS design_review_card_updates (
      conversation TEXT NOT NULL, decisionId TEXT NOT NULL, decisionVersion INTEGER NOT NULL,
      body TEXT, sentAt INTEGER NOT NULL, outcome TEXT, retryAt INTEGER NOT NULL DEFAULT 0,
      editFinished INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (conversation, decisionId, decisionVersion)
    )`);
  }

  public has(key: DesignCardKey) {
    return (
      this.db
        .query(`SELECT 1 FROM design_review_card_updates
      WHERE conversation=? AND decisionId=? AND decisionVersion=? AND (body IS NOT NULL OR editFinished=1)`)
        .get(...key) !== null
    );
  }

  public remember(key: DesignCardKey, card: OutgoingActivity, sentAt: number) {
    const attachment = card.attachments?.[0];

    if (
      attachment?.contentType !== "application/vnd.microsoft.card.adaptive" ||
      !Array.isArray(attachment.content["body"])
    ) {
      throw new Error("Missing design approval card body");
    }

    const blocks = attachment.content["body"] as { id?: string }[];

    const body = JSON.stringify(
      blocks.filter((block) => block.id !== "design-text-reply"),
    );

    this.db
      .query(`INSERT INTO design_review_card_updates
      (conversation,decisionId,decisionVersion,body,sentAt) VALUES(?,?,?,?,?)
      ON CONFLICT(conversation,decisionId,decisionVersion) DO UPDATE SET body=excluded.body
      WHERE body IS NULL AND editFinished=0`)
      .run(...key, body, sentAt);
  }

  public needsSnapshot(key: DesignCardKey) {
    return (
      !this.has(key) &&
      this.db
        .query(`SELECT 1 FROM design_review_cards
      WHERE conversation=? AND decisionId=? AND decisionVersion=? AND message IS NOT NULL`)
        .get(...key) !== null
    );
  }

  public record(key: DesignCardKey, option: unknown, now: number) {
    if (option !== "approve-design" && option !== "request-changes") {
      return;
    }

    const result = this.db
      .query(`INSERT INTO design_review_card_updates
      (conversation,decisionId,decisionVersion,outcome,sentAt) VALUES(?,?,?,?,?)
      ON CONFLICT(conversation,decisionId,decisionVersion) DO UPDATE
      SET outcome=excluded.outcome,sentAt=excluded.sentAt WHERE outcome IS NULL AND editFinished=0`)
      .run(...key, option, now);

    return result.changes ? option : undefined;
  }

  public async flush(
    conversation: string,
    send: SendDesignActivity,
    now: number,
    cutoff: number,
    signal: AbortSignal,
    log: (message: string) => void,
  ) {
    this.db
      .query(
        "DELETE FROM design_review_card_updates WHERE conversation=? AND sentAt<?",
      )
      .run(conversation, cutoff);

    const pending = this.db
      .query<
        {
          decisionId: string;
          decisionVersion: number;
          body: string;
          outcome: "approve-design" | "request-changes";
          message: string;
        },
        [string, number]
      >(`SELECT u.decisionId,u.decisionVersion,u.body,u.outcome,c.message
      FROM design_review_card_updates u JOIN design_review_cards c USING (conversation,decisionId,decisionVersion)
      WHERE u.conversation=? AND u.outcome IS NOT NULL AND u.body IS NOT NULL AND u.editFinished=0
        AND u.retryAt<=? AND c.message IS NOT NULL
      ORDER BY u.retryAt, u.sentAt LIMIT 4`)
      .all(conversation, now);

    const finish = this.db
      .query(`UPDATE design_review_card_updates SET body=NULL, editFinished=1
      WHERE conversation=? AND decisionId=? AND decisionVersion=?`);

    const results = await Promise.allSettled(
      pending.map(
        async ({ decisionId, decisionVersion, body, outcome, message }) => {
          signal.throwIfAborted();
          const key = [conversation, decisionId, decisionVersion] as const;
          this.db
            .query(`UPDATE design_review_card_updates SET retryAt=?
        WHERE conversation=? AND decisionId=? AND decisionVersion=?`)
            .run(now + 30_000, ...key);

          try {
            const status =
              outcome === "approve-design" ? "Approved" : "Changes requested";

            const evidence = JSON.parse(body) as readonly unknown[];

            if (!Array.isArray(evidence)) {
              throw new Error("Missing design approval card evidence");
            }

            const result = await send(
              {
                type: "message",
                attachments: [
                  {
                    contentType: "application/vnd.microsoft.card.adaptive",
                    content: {
                      type: "AdaptiveCard",
                      version: "1.5",
                      fallbackText: status,
                      body: [
                        ...(evidence as unknown[]),
                        {
                          type: "TextBlock",
                          text: status,
                          weight: "Bolder",
                          wrap: true,
                        },
                      ],
                    },
                  },
                ],
              },
              message,
            );

            if (result !== null) {
              finish.run(...key);
            }
          } catch (error) {
            signal.throwIfAborted();

            if (
              error instanceof ConnectorError &&
              [400, 401, 403, 404, 410].includes(error.status)
            ) {
              finish.run(...key);
            }

            log("Teams design card outcome update unavailable");
          }
        },
      ),
    );

    if (
      !signal.aborted &&
      results.some((result) => result.status === "rejected")
    ) {
      log("Teams design card outcome update unavailable");
    }
  }
}

export function cardMessage(value: string) {
  return {
    statusCode: 200 as const,
    type: "application/vnd.microsoft.activity.message" as const,
    value,
  };
}
