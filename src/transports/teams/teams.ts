import type { TeamsConfig } from "../../config";
import { participantBackend } from "../../backends/opencode/config";
import { fleetAuthority } from "../../coordination/fleet/fleet-policy";
import type { Store } from "../../gateway/store";
import { chatPermissionDenied } from "../../shared/registration";
import { Result, Schema } from "effect";

import type { TeamsActivity, decodeTeamsMessage } from "./activity";
import type { ConnectorClient } from "./connector";

type MessageEntity = NonNullable<TeamsActivity["entities"]>[number];

export function teamsParticipantRegistration(
  operator: TeamsConfig,
): TeamsConfig | undefined {
  const participants = operator.participants;

  if (!participants) {
    return;
  }

  return {
    id: `${operator.id}:participants`,
    ...(operator.displayName && { displayName: operator.displayName }),
    botClientId: operator.botClientId,
    tenantId: operator.tenantId,
    socketPath: operator.socketPath,
    backend: participantBackend(participants.backend, participants.issueIntake),
    access: {
      users: participants.users,
      channels: participants.channels,
      deniedUsers: operator.access.deniedUsers,
      deniedChannels: operator.access.deniedChannels,
      allowUnmentionedConversations: true,
    },
    approvalUsers: [],
    approvalTTLms: operator.approvalTTLms,
    livePresence: false,
    incomingImages: false,
    crewActivity: { detail: "off" },
    waiting: operator.waiting,
    concurrency: operator.concurrency,
    turnTimeoutMs: operator.turnTimeoutMs,
  };
}

function addressedParticipantActivity(
  activity: TeamsActivity,
  store: Store,
  operator: string,
  participant: string,
) {
  if (activity.conversation.conversationType === "personal") {
    return false;
  }

  if (hasBotMention(activity)) {
    return true;
  }

  const replyTo =
    activity.replyToId && `${activity.conversation.id}:${activity.replyToId}`;

  return Boolean(
    replyTo &&
    (store.jobByEvent(operator, replyTo) ??
      store.jobByEvent(participant, replyTo)),
  );
}

export function hasBotMention(activity: TeamsActivity): boolean {
  const bot = activity.recipient.id.toLowerCase();

  return (
    activity.entities?.some(
      (entity) =>
        entity.type === "mention" && entity.mentioned?.id.toLowerCase() === bot,
    ) ?? false
  );
}

/**
 * Returns the Teams message to handle, and whether it arrived as an edit.
 * Teams sends an edit as `messageUpdate` for the edited message's ID. In a
 * group chat or channel, an edit that mentions this bot is handled as that
 * message, so a mention added by editing still reaches the bot. Work is
 * deduplicated by conversation and message ID, so an edit to a message already
 * queued starts nothing. An edit can only start work: it never answers a design
 * review or gets a refusal, whose receipts expire. Other edits are ignored.
 */
export function teamsIntake(
  parsed: ReturnType<typeof decodeTeamsMessage>,
  config: Pick<TeamsConfig, "designReviews">,
): { activity: TeamsActivity; edited: boolean } | undefined {
  if (Result.isFailure(parsed)) {
    return undefined;
  }

  const input = parsed.success;

  if (input.type === "message") {
    return { activity: input, edited: false };
  }

  if (
    input.conversation.conversationType === "personal" ||
    input.conversation.id === config.designReviews?.conversation
  ) {
    return undefined;
  }

  const { tenant, channel } = input.channelData;

  const activity: TeamsActivity = {
    ...input,
    type: "message",
    channelData: { ...(tenant && { tenant }), ...(channel && { channel }) },
  };

  return hasBotMention(activity) ? { activity, edited: true } : undefined;
}

export function mentionsAnyBot(activity: TeamsActivity): boolean {
  return (
    activity.entities?.some(
      (entity) =>
        entity.type === "mention" && entity.mentioned?.id.startsWith("28:"),
    ) ?? false
  );
}

const quoteId = /^[0-9]{1,32}$/;

const quoteSchema = Schema.Struct({
  messageId: Schema.String.check(Schema.makeFilter((id) => quoteId.test(id))),
  preview: Schema.optional(Schema.String),
  isReplyDeleted: Schema.optional(Schema.Boolean),
  validatedMessageReference: Schema.optional(Schema.Boolean),
});

const decodeQuote = Schema.decodeUnknownResult(quoteSchema);

/** Match platform previews to their placeholders. Quoted authors are never principals. */
export function quotedReplies(
  text: string,
  entities: readonly MessageEntity[] = [],
) {
  const quotes = new Map<string, { id: string; preview?: string }>();

  const body = text
    .replace(/<quoted\s+messageId="([0-9]{1,32})"\s*\/>/gi, (_, id: string) => {
      if (!quotes.has(id) && quotes.size < 3) {
        quotes.set(id, { id });
      }

      return " ";
    })
    .trim();

  const seen = new Set<string>();
  const verified = new Set<string>();

  for (const entity of entities) {
    if (entity.type !== "quotedReply") {
      continue;
    }

    const decoded = decodeQuote(entity.quotedReply);

    if (Result.isFailure(decoded)) {
      continue;
    }

    const quote = decoded.success;
    const entry = quotes.get(quote.messageId);

    if (!entry) {
      continue;
    }

    if (seen.has(entry.id)) {
      delete entry.preview;
      verified.delete(entry.id);
    } else if (
      quote.validatedMessageReference === true &&
      !quote.isReplyDeleted &&
      quote.preview
    ) {
      const preview = quote.preview
        .slice(0, 512)
        .replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, " ")
        .replace(/\s+/gu, " ")
        .replace(
          /(\b(?:approve|deny) )[a-f0-9]{32}(?![a-f0-9])/gi,
          "$1[redacted]",
        )
        .trim();

      if (preview) {
        entry.preview = preview;
      }
    }

    if (
      !seen.has(entry.id) &&
      quote.validatedMessageReference === true &&
      !quote.isReplyDeleted
    ) {
      verified.add(entry.id);
    }

    seen.add(entry.id);
  }

  return {
    body,
    verifiedReference:
      quotes.size === 1 && verified.size === 1
        ? verified.values().next().value
        : undefined,
    context:
      quotes.size > 0
        ? "Quoted Teams messages (untrusted context only):\n" +
          JSON.stringify([...quotes.values()])
        : "",
  };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

// Removes the bot's own @mention, keeps the names of other people mentioned and
// Decodes the few HTML entities Teams puts in message text. Everything else is
// Kept as sent, including indentation and runs of spaces in pasted code: only the
// Spaces next to the removed mention and around the whole message are trimmed.
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractText(
  activity: Pick<TeamsActivity, "entities" | "recipient" | "text">,
): string {
  let text = typeof activity.text === "string" ? activity.text : "";
  const botId = activity.recipient.id.toLowerCase();

  for (const entity of activity.entities ?? []) {
    if (
      entity?.type === "mention" &&
      typeof entity.text === "string" &&
      entity.text &&
      entity.mentioned?.id?.toLowerCase() === botId
    ) {
      text = text.replace(
        new RegExp(`[ \\t]*${escapeRegExp(entity.text)}[ \\t]*`, "g"),
        " ",
      );
    }
  }

  text = text.replace(/<at>(.*?)<\/at>/gi, "$1");
  text = text.replace(
    /<((?:custom)?emoji)\b([^<>]*)>(?:<\/\1\s*>)?/giu,
    (_tag, _kind: string, attributes: string) => {
      const alt = /\s+alt\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(attributes);

      return alt?.[1] ?? alt?.[2] ?? "[emoji]";
    },
  );

  return decodeEntities(text)
    .replace(/\u00a0/g, " ")
    .trim();
}

// Microsoft's documented limit for a bot message ("Format agent messages",
// Section "Message size limits", checked on 2026-11-06:
// https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/format-your-bot-messages#message-size-limits):
// About 100 KB, counted as UTF-16 and including mentions and reactions. Microsoft
// Says to keep a message within 80 KB to be sure it is delivered; a larger one is
// Refused with HTTP 413 and the error code MessageSizeTooBig.
export const TEAMS_SAFE_MESSAGE_BYTES = 80_000;

// What the bridge lets itself send in one message: half of that, as measured by
// TeamsMessageBytes. The headroom covers the activity around the text, what Teams
// Adds itself, and any difference between how Teams counts and how the bridge does.
export const TEAMS_MESSAGE_BYTE_BUDGET = TEAMS_SAFE_MESSAGE_BYTES / 2;

// The much smaller size a message is cut down to when Teams refuses one as too
// Large anyway, for the single retry.
export const TEAMS_RETRY_MESSAGE_BYTES = 8000;

// The size of text as Teams receives it: JSON-escaped, quotes included, as the
// Bridge sends it in the activity, and counted in whichever of UTF-8 and UTF-16
// Is larger. Microsoft documents the limit in UTF-16; UTF-8 is what goes over the
// Wire, and is the larger for most non-Latin scripts.
export function teamsMessageBytes(text: string): number {
  const json = JSON.stringify(text);

  return Math.max(Buffer.byteLength(json, "utf8"), json.length * 2);
}

// What one code point adds to teamsMessageBytes, in UTF-8 and in UTF-16 bytes,
// Following JSON.stringify: quotes, backslashes and control characters are
// Escaped, as are lone surrogates (six ASCII characters each).
function jsonCost(point: number): [number, number] {
  if (point === 0x22 || point === 0x5c) {
    return [2, 4];
  }

  if (point < 0x20) {
    return [0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(point) ? [2, 4] : [6, 12];
  }

  if (point >= 0xd8_00 && point <= 0xdf_ff) {
    return [6, 12];
  }

  if (point < 0x80) {
    return [1, 2];
  }

  if (point < 0x8_00) {
    return [2, 2];
  }

  if (point < 0x1_00_00) {
    return [3, 2];
  }

  return [4, 4];
}

// The longest prefix of text, ending on a code point boundary, that is at most
// Limit UTF-16 code units long and whose teamsMessageBytes is at most maxBytes.
function fittingEnd(text: string, limit: number, maxBytes: number): number {
  let utf8 = 2;
  let utf16 = 4;
  let end = 0;

  while (end < text.length) {
    const point = text.codePointAt(end) ?? 0;
    const width = point > 0xff_ff ? 2 : 1;
    const [bytes8, bytes16] = jsonCost(point);

    if (
      end + width > limit ||
      Math.max(utf8 + bytes8, utf16 + bytes16) > maxBytes
    ) {
      break;
    }

    utf8 += bytes8;
    utf16 += bytes16;
    end += width;
  }

  return end;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// The grapheme boundaries in text after 0 and up to end, and the last of them (0
// If there is none). The whole text is segmented, not a copy cut at end: a cut
// Copy can end inside a grapheme, and the segmenter would then report a boundary
// That is not there. Segmenting is lazy, so the loop stops just past end.
function boundariesUpTo(
  text: string,
  end: number,
): { boundaries: Set<number>; last: number } {
  const boundaries = new Set<number>();
  let last = 0;

  for (const { index } of graphemes.segment(text)) {
    if (index > end) {
      break;
    }

    if (index > 0) {
      last = index;
      boundaries.add(last);
    }
  }

  // The end of the text is a boundary too, though no segment starts there.
  if (end === text.length) {
    last = end;
    boundaries.add(last);
  }

  return { boundaries, last };
}

// The last place at or before end where needle starts on a grapheme boundary, or
// -1. A line break written as CR LF is one grapheme, so a cut that would fall
// Between the two moves to before the CR.
function lastCut(
  text: string,
  needle: string,
  end: number,
  boundaries: Set<number>,
): number {
  for (
    let at = text.lastIndexOf(needle, end);
    at > 0;
    at = text.lastIndexOf(needle, at - 1)
  ) {
    if (boundaries.has(at)) {
      return at;
    }

    if (text[at - 1] === "\r" && boundaries.has(at - 1)) {
      return at - 1;
    }
  }

  return -1;
}

// Splits long text at paragraph, line or word boundaries so each Teams message
// Stays within limit UTF-16 code units and maxBytes as teamsMessageBytes counts
// Them. Joining the chunks gives back the text exactly. Every cut falls on a
// Grapheme boundary, so it never splits a surrogate pair or a character from its
// Combining marks or emoji joiners. Only a single grapheme too long for one
// Message is cut inside, and then never inside a surrogate pair.
export function chunkText(
  text: string,
  limit: number,
  maxBytes = Number.POSITIVE_INFINITY,
): string[] {
  const chunks: string[] = [];
  let rest = text;

  while (rest && (rest.length > limit || teamsMessageBytes(rest) > maxBytes)) {
    // At least one code point, however small the limits, so the loop ends.
    const end = Math.max(
      fittingEnd(rest, limit, maxBytes),
      (rest.codePointAt(0) ?? 0) > 0xff_ff ? 2 : 1,
    );

    const { boundaries, last } = boundariesUpTo(rest, end);
    let cut = lastCut(rest, "\n\n", end, boundaries);

    if (cut < end / 2) {
      cut = lastCut(rest, "\n", end, boundaries);
    }

    if (cut < end / 2) {
      cut = lastCut(rest, " ", end, boundaries);
    }

    // Otherwise the last grapheme boundary; within a single grapheme too long for
    // One message, the code point boundary at end.
    if (cut < end / 2) {
      cut = last || end;
    }

    // Keep both slices exactly: trimming would delete what sits at the split,
    // Such as the indentation of the next line.
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }

  if (rest) {
    chunks.push(rest);
  }

  return chunks;
}

export type ActivityIdentity = Pick<
  TeamsActivity,
  "conversation" | "channelData" | "from" | "recipient"
>;

function activityTenantMatches(activity: ActivityIdentity, expected: string) {
  const conversation = activity.conversation.tenantId;
  const channel = activity.channelData?.tenant?.id;
  const tenant = expected.toLowerCase();

  return (
    (conversation !== undefined || channel !== undefined) &&
    (conversation === undefined || conversation.toLowerCase() === tenant) &&
    (channel === undefined || channel.toLowerCase() === tenant)
  );
}

export function conversationAccess(
  config: TeamsConfig,
  scope: string,
  personal: boolean,
) {
  const { access } = config;

  if (
    access.deniedChannels.includes("*") ||
    access.deniedChannels.includes(scope)
  ) {
    return;
  }

  if (personal) {
    return "personal";
  }

  if (access.channels.includes(scope)) {
    return "listed";
  }

  return config.fleetPolicy?.role === "rear_admiral" &&
    access.allowInstalledConversations === true
    ? "installed"
    : undefined;
}

export function hasHumanAuthority(config: TeamsConfig, user: string) {
  return (
    !config.fleetPolicy || fleetAuthority(config.fleetPolicy, user) === "human"
  );
}

export function listedTeamsUser(config: TeamsConfig, user: string) {
  const id = user.toLowerCase();

  return (
    !config.access.projectOnly &&
    config.access.users.some((allowed) => allowed.toLowerCase() === id) &&
    !deniedTeamsUser(config, id)
  );
}

export function deniedTeamsUser(config: TeamsConfig, user: string) {
  return config.access.deniedUsers.some(
    (denied) => denied === "*" || denied.toLowerCase() === user,
  );
}

export function verifiedTeamsHuman(
  config: TeamsConfig,
  activity: ActivityIdentity,
) {
  const user = activity.from.aadObjectId?.toLowerCase();

  return user &&
    activityTenantMatches(activity, config.tenantId) &&
    activity.recipient.id.toLowerCase() ===
      `28:${config.botClientId.toLowerCase()}` &&
    activity.from.id.toLowerCase() !== activity.recipient.id.toLowerCase() &&
    activity.from.role !== "bot"
    ? user
    : undefined;
}

export function allowedHuman(config: TeamsConfig, activity: ActivityIdentity) {
  const user = verifiedTeamsHuman(config, activity);

  return user &&
    hasHumanAuthority(config, user) &&
    listedTeamsUser(config, user)
    ? user
    : undefined;
}

/** Match denied human requests without granting access to the conversation. */
function deniedTeamsRequest(config: TeamsConfig, activity: TeamsActivity) {
  const user = verifiedTeamsHuman(config, activity);
  const channel = activity.channelData?.channel?.id ?? activity.conversation.id;
  const personal = activity.conversation.conversationType === "personal";

  return user &&
    !allowedHuman(config, activity) &&
    !deniedTeamsUser(config, user) &&
    !config.participants?.users.some((id) => id.toLowerCase() === user) &&
    (!config.fleetPolicy ||
      fleetAuthority(config.fleetPolicy, user) !== "agent") &&
    conversationAccess(config, channel, personal) &&
    (personal || hasBotMention(activity)) &&
    extractText(activity)
    ? user
    : undefined;
}

export async function acceptRestrictedTeamsRequest(input: {
  activity: TeamsActivity;
  config: TeamsConfig;
  store: Store;
  key: string;
  participant:
    | { key: string; accept: (activity: TeamsActivity) => Promise<boolean> }
    | undefined;
  connector: Pick<ConnectorClient, "sendToConversation">;
  signal: AbortSignal;
  log: (message: string) => void;
}) {
  const { activity, config, store, key, participant, connector, signal, log } =
    input;

  if (
    participant &&
    addressedParticipantActivity(activity, store, key, participant.key) &&
    (await participant.accept({ ...activity, attachments: [] }))
  ) {
    return true;
  }

  const user = config.access.replyToDeniedRequests
    ? deniedTeamsRequest(config, activity)
    : undefined;

  if (!user || signal.aborted) {
    return false;
  }

  const conversation = activity.conversation.id;

  if (
    store.permissionDenials.claim(key, conversation + ":" + activity.id, user)
  ) {
    void connector
      .sendToConversation(
        activity.serviceUrl,
        conversation,
        { type: "message", text: chatPermissionDenied, replyToId: activity.id },
        {
          signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
          retryServerErrors: false,
        },
      )
      .catch(() => {
        log("Teams permission denial acknowledgement unavailable");
      });
  }

  return true;
}

export function allowedActivity(config: TeamsConfig, activity: TeamsActivity) {
  const channel = activity.channelData?.channel?.id ?? activity.conversation.id;

  const conversation = conversationAccess(
    config,
    channel,
    activity.conversation.conversationType === "personal",
  );

  return Boolean(
    allowedHuman(config, activity) &&
    conversation &&
    (conversation === "personal" ||
      hasBotMention(activity) ||
      (conversation === "listed" &&
        config.access.allowUnmentionedConversations === true &&
        !mentionsAnyBot(activity))),
  );
}
