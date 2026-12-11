import { Predicate, Schema } from "effect";
import {
  settingsDefault,
  settingsPattern,
  settingsUUID,
} from "../../config/settings-schema";
import { isAllowedServiceUrl } from "./service-url";

const account = Schema.Struct({
  id: Schema.String.check(Schema.isMinCodePoints(1)),
  aadObjectId: Schema.optional(settingsUUID),
  role: Schema.optional(Schema.String),
  name: Schema.optional(Schema.NullOr(Schema.String)),
});

const timestamp = Schema.String.check(
  settingsPattern(
    /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z)$/,
  ),
).annotate({ format: "date-time" });

const channelDataFields = {
  tenant: Schema.optional(Schema.Struct({ id: settingsUUID })),
  channel: Schema.optional(Schema.Struct({ id: Schema.String })),
};

const activityIdentity = {
  id: Schema.String.check(
    Schema.isMinCodePoints(1),
    Schema.isMaxCodePoints(512),
  ),
  replyToId: Schema.optional(
    Schema.String.check(Schema.isBetweenCodePoints(1, 512)),
  ),
  channelId: Schema.Literal("msteams"),
  serviceUrl: Schema.String.check(Schema.makeFilter(isAllowedServiceUrl)),
  from: account,
  recipient: account,
  conversation: Schema.Struct({
    id: Schema.String.check(
      Schema.isMinCodePoints(1),
      Schema.isMaxCodePoints(1024),
    ),
    conversationType: Schema.Literals(["personal", "channel", "groupChat"]),
    tenantId: Schema.optional(settingsUUID),
  }),
  channelData: Schema.optional(Schema.Struct(channelDataFields)),
  timestamp: Schema.optional(timestamp),
};

export const activitySchema = Schema.Struct({
  type: Schema.Literal("message"),
  ...activityIdentity,
  attachments: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.optional(Schema.Unknown),
        contentType: Schema.optional(Schema.String),
        contentUrl: Schema.optional(Schema.String),
        content: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
  text: Schema.String.check(Schema.isMaxCodePoints(40_000)).pipe(
    settingsDefault(""),
  ),
  entities: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          text: Schema.optional(Schema.String),
          mentioned: Schema.optional(account),
          quotedReply: Schema.optional(Schema.Unknown),
        }),
      ),
    ),
  ),
});

export type TeamsActivity = typeof activitySchema.Type;

/** Teams sends a person's edit to an earlier message as `messageUpdate`. */
export const editActivitySchema = Schema.Struct({
  ...activitySchema.fields,
  type: Schema.Literal("messageUpdate"),
  channelData: Schema.Struct({
    ...channelDataFields,
    eventType: Schema.Literal("editMessage"),
  }),
});

export const decodeTeamsMessage = Schema.decodeUnknownResult(
  Schema.Union([activitySchema, editActivitySchema]),
);

const revisionNotes = Schema.String.check(Schema.isMaxCodePoints(2000));

export const designCardInvokeSchema = Schema.Struct({
  ...activityIdentity,
  type: Schema.Literal("invoke"),
  name: Schema.Literal("adaptiveCard/action"),
  value: Schema.Struct({
    trigger: Schema.Literal("manual"),
    action: Schema.Struct({
      type: Schema.Literal("Action.Execute"),
      verb: Schema.Literals(["approveDesign", "requestDesignChanges"]),
      data: Schema.Struct({
        reviewToken: settingsUUID,
        revisionNotes: Schema.optional(revisionNotes),
      }),
    }),
  }),
});

export type DesignCardInvoke = typeof designCardInvokeSchema.Type;

/** Teams' content type for a file uploaded to a personal chat. */
export const teamsFileUpload =
  "application/vnd.microsoft.teams.file.download.info";

/** An attachment's content type without parameters, in lower case. */
export function attachmentType(contentType: string | undefined) {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** Counts the `<attachment id>` markers Teams puts in the message HTML. */
export function attachmentMarkers(activity: TeamsActivity) {
  return [
    activity.text,
    ...(activity.attachments ?? []).map((item) => item.content),
  ]
    .filter((part) => Predicate.isString(part))
    .reduce(
      (count, part) => count + part.split("<attachment id=").length - 1,
      0,
    );
}
