import type { TeamsConfig } from "../../config";
import {
  type ProjectChatInput,
  quoteProjectSenderClaims,
} from "../../gateway/project-chat-input";
import type { TeamsActivity } from "./activity";
import type { TeamsDocuments } from "./inbound-documents";
import { incomingImageRefs } from "./inbound-images";
import { extractText, quotedReplies } from "./teams";

export function teamsSenderName(activity: TeamsActivity) {
  const displayName = activity.from.name
    ?.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .trim();

  return displayName && Array.from(displayName).slice(0, 200).join("");
}

export function prepareTeamsMessage(
  config: TeamsConfig,
  activity: TeamsActivity,
  documents: TeamsDocuments,
  projectChat: ProjectChatInput | undefined,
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
      ? ["teams:image-unavailable"]
      : images.refs;

  const prepared = projectChat
    ? { files: imageRefs, hasDocuments: libraryFile }
    : documents.prepare(activity, imageRefs);

  if (!body && prepared.files.length === 0 && !prepared.hasDocuments) {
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

  return { ...prepared, body, text, senderName };
}
