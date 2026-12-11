import { Schema } from "effect";
import {
  fleetJobSchema,
  nativeMakerSchema,
} from "../coordination/fleet/protocol";
import { notificationContextSchema } from "../notifications/preferences/notifications";
import { inboundReactionSchema } from "../shared/reactions";
import type { Job } from "./store-types";
import { projectChatInputSchema } from "./project-chat-input";

export type StoredJob = Omit<
  Job,
  | "deferDelivery"
  | "fleet"
  | "ircRequestChannel"
  | "makers"
  | "notification"
  | "slackReaction"
  | "projectChat"
> & {
  deferDelivery: number;
  ircRequestChannel: string | null;
  fleet_context: string | null;
  makers: string | null;
  fleet_exported: number;
  notification_context: string | null;
  notification_held: number;
  slack_reaction: string | null;
  project_chat_context: string | null;
};

const decodeReaction = Schema.decodeUnknownSync(inboundReactionSchema);
const decodeNotification = Schema.decodeUnknownSync(notificationContextSchema);
const decodeFleet = Schema.decodeUnknownSync(fleetJobSchema);
const decodeProjectChatInput = Schema.decodeUnknownSync(projectChatInputSchema);

const decodeMakers = Schema.decodeUnknownSync(
  Schema.mutable(Schema.Array(nativeMakerSchema)),
);

export function decodeProjectChat(value: string) {
  return decodeProjectChatInput(JSON.parse(value));
}

export function decodeStoredJob(row: StoredJob): Job {
  const {
    fleet_context,
    ircRequestChannel,
    makers,
    fleet_exported: _exported,
    notification_context,
    notification_held: _notificationHeld,
    slack_reaction,
    project_chat_context,
    ...job
  } = row;

  return {
    ...job,
    deferDelivery: row.deferDelivery === 1,
    ...(ircRequestChannel && { ircRequestChannel }),
    ...(slack_reaction && {
      slackReaction: decodeReaction(JSON.parse(slack_reaction)),
    }),
    ...(project_chat_context && {
      projectChat: decodeProjectChat(project_chat_context),
    }),
    ...(notification_context && {
      notification: decodeNotification(JSON.parse(notification_context)),
    }),
    ...(fleet_context && {
      fleet: decodeFleet(JSON.parse(fleet_context)),
    }),
    ...(makers && {
      makers: decodeMakers(JSON.parse(makers)),
    }),
  };
}

export function decodeJob(row: StoredJob | null): Job | null {
  return row && decodeStoredJob(row);
}
