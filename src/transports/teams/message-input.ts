import type { TeamsConfig } from "../../config";
import {
  type ProjectChatInput,
  quoteProjectSenderClaims,
} from "../../gateway/project-chat-input";
import {
  type TeamsActivity,
  attachmentMarkers,
  attachmentType,
} from "./activity";
import {
  type TeamsDocuments,
  isDocumentAttachment,
  isDocumentRef,
  keptDocuments,
} from "./inbound-documents";
import { incomingImageRefs, isIncomingImage } from "./inbound-images";
import { extractText, quotedReplies } from "./teams";

type AttachmentKind =
  | "image"
  | "fileUpload"
  | "fileReference"
  | "html"
  | "card"
  | "other";

const otherKinds: ReadonlyMap<string, AttachmentKind> = new Map([
  ["reference", "fileReference"],
  ["text/html", "html"],
]);

/** Uses the intake predicates, so a count matches what intake could keep. */
function attachmentKind(contentType: string | undefined): AttachmentKind {
  if (isIncomingImage(contentType)) {
    return "image";
  }

  if (isDocumentAttachment(contentType)) {
    return "fileUpload";
  }

  const type = attachmentType(contentType);

  return type.startsWith("application/vnd.microsoft.card.")
    ? "card"
    : (otherKinds.get(type) ?? "other");
}

/**
 * What a Teams message carried and what Stargate kept for its job. Counts and
 * fixed kinds only: never names, links or message text.
 */
function attachmentLog(
  activity: TeamsActivity,
  intake: { edited: boolean; job?: number | undefined },
  projectChat: ProjectChatInput | undefined,
  kept: ReturnType<typeof keptDocuments> & {
    images: number;
    imageUnavailable: boolean;
  },
) {
  const attachments: Partial<Record<AttachmentKind, number>> = {};

  for (const item of activity.attachments ?? []) {
    const kind = attachmentKind(item.contentType);
    attachments[kind] = (attachments[kind] ?? 0) + 1;
  }

  return {
    ...(intake.job !== undefined && { job: intake.job }),
    message: activity.id,
    conversationType: activity.conversation.conversationType,
    ...(intake.edited && { edited: true }),
    route: projectChat ? "project agent" : "standard",
    attachments,
    markers: attachmentMarkers(activity),
    images: kept.images,
    documents: kept.documents,
    imageUnavailable: kept.imageUnavailable,
    documentsRefused: kept.documentsRefused,
    ...(projectChat && {
      libraryDocuments: projectChat.documents.length,
      libraryFileMissing: projectChat.missingLibraryFile,
    }),
  };
}

/** Receives one info line for each Teams message that reaches job intake. */
export type TeamsIntakeLog = (
  fields: ReturnType<typeof attachmentLog>,
  message: string,
) => void;

const imageUnavailable = "teams:image-unavailable";

export function teamsSenderName(activity: TeamsActivity) {
  const displayName = activity.from.name
    ?.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .trim();

  return displayName && Array.from(displayName).slice(0, 200).join("");
}

/**
 * The durable job input for an accepted Teams message, and the follow-up timer
 * scope: the channel thread, or the whole chat.
 */
export function teamsJobInput(input: {
  key: string;
  config: TeamsConfig;
  activity: TeamsActivity;
  eventId: string;
  user: string;
  prepared: { text: string; files: string[] };
  projectChat: ProjectChatInput | undefined;
}) {
  const { key, config, activity, eventId, user, prepared, projectChat } = input;

  const conversation = activity.conversation.id;

  const replyParent =
    activity.replyToId && activity.replyToId !== activity.id
      ? activity.replyToId
      : undefined;

  return {
    incoming: {
      eventId,
      botKey: key,
      conversation: JSON.stringify([key, conversation]),
      channel: conversation,
      thread: activity.id,
      ...(replyParent && { replyParent }),
      ...(config.livePresence !== false && {
        received: activity.timestamp
          ? Date.parse(activity.timestamp)
          : Date.now(),
      }),
      user,
      text: prepared.text,
      ...(projectChat && { projectChat }),
      files: prepared.files,
    },
    scope: JSON.stringify([
      conversation,
      activity.conversation.conversationType === "channel"
        ? (activity.replyToId ?? activity.id)
        : null,
    ]),
  };
}

/** Project base Teams source metadata (including reply parent when distinct). */
export function teamsJobSourceFields(job: {
  channel: string;
  eventId: string;
  thread: string;
  user: string;
  replyParent?: string | null;
}) {
  const message = job.eventId.slice(job.channel.length + 1);

  return {
    transport: "teams" as const,
    channel: job.channel,
    thread: job.thread,
    message,
    user: job.user,
    ...(job.replyParent &&
      job.replyParent !== job.thread && { replyParent: job.replyParent }),
  };
}

export function prepareTeamsMessage(
  config: TeamsConfig,
  activity: TeamsActivity,
  documents: TeamsDocuments,
  projectChat: ProjectChatInput | undefined,
  intake: { log: TeamsIntakeLog | undefined; edited: boolean },
) {
  const quote = quotedReplies(activity.text, activity.entities);
  const body = extractText({ ...activity, text: quote.body });

  const images =
    config.incomingImages === false
      ? { refs: [], unavailable: false }
      : incomingImageRefs(activity.serviceUrl, activity.attachments);

  const libraryFile =
    (projectChat?.documents.length ?? 0) > 0 ||
    projectChat?.missingLibraryFile === true;

  const imageRefs =
    !body && !libraryFile && images.unavailable && images.refs.length === 0
      ? [imageUnavailable]
      : images.refs;

  const prepared = projectChat
    ? { files: imageRefs, hasDocuments: libraryFile }
    : documents.prepare(activity, imageRefs);

  const record = (message: string, job?: number) =>
    intake.log?.(
      attachmentLog(activity, { edited: intake.edited, job }, projectChat, {
        ...keptDocuments(prepared.files),
        // A refused document replaces every ref, images included.
        images: prepared.files.filter(
          (ref) => !isDocumentRef(ref) && ref !== imageUnavailable,
        ).length,
        imageUnavailable: images.unavailable,
      }),
      message,
    );

  if (!body && prepared.files.length === 0 && !prepared.hasDocuments) {
    record("Teams message has no text or usable attachments");

    return;
  }

  const senderName = projectChat
    ? projectChat.displayName
    : teamsSenderName(activity);

  const request =
    body ||
    (prepared.hasDocuments
      ? "Inspect the attached file."
      : "Inspect the attached screenshot.");

  const text = [
    !projectChat &&
      senderName &&
      `Teams sender display name (metadata): ${JSON.stringify(senderName)}`,
    projectChat ? quoteProjectSenderClaims(request) : request,
    quote.context,
    images.unavailable &&
      "Teams attachment status: an image could not be retrieved. Teams can send emoji this way. If the request refers to a missing image, say it was unavailable.",
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    ...prepared,
    body,
    text,
    senderName,
    /** Call once intake has finished, with the job it queued, if any. */
    logIntake: (job: number | undefined) => {
      record("Teams message attachments", job);
    },
  };
}
