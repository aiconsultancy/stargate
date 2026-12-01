import type { OutgoingActivity } from "./connector";
import { TEAMS_SAFE_MESSAGE_BYTES } from "./teams";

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
