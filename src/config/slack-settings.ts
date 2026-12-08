import { Schema, SchemaTransformation } from "effect";
import { textMentionRuleSchema } from "../shared/mentions";
import {
  settingsDefault,
  settingsPattern,
  settingsRefine,
  settingsStruct,
  settingsURL,
} from "./settings-schema";

// HTTP is permitted only for Tailscale names/addresses. Public routes need TLS.
const pairingOrigin = settingsURL
  .check(Schema.isMaxCodePoints(2048))
  .check(
    settingsRefine(
      (value) => {
        if (!URL.canParse(value) || !/^https?:\/\//i.test(value)) {
          return false;
        }

        const url = new URL(value);

        if (
          /[\s\\?#@]/.test(value) ||
          url.username ||
          url.password ||
          url.pathname !== "/"
        ) {
          return false;
        }

        if (url.protocol === "https:") {
          return true;
        }

        if (url.protocol !== "http:") {
          return false;
        }

        const host = url.hostname;
        const parts = host.split(".").map(Number);

        return (
          host.endsWith(".ts.net") ||
          (parts.length === 4 &&
            parts.every(
              (part) => Number.isInteger(part) && part >= 0 && part <= 255,
            ) &&
            parts[0] === 100 &&
            (parts[1] ?? 0) >= 64 &&
            (parts[1] ?? 256) <= 127) ||
          host.startsWith("[fd7a:115c:a1e0:")
        );
      },
      {
        message:
          "Use an HTTPS origin, or an HTTP Tailscale origin, without credentials, path, query or fragment",
      },
    ),
  )
  .pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({
        // The checks above own rejection. Failure-only diagnostic decoding
        // Disables checks and must retain the string instead of throwing.
        decode: (value) =>
          URL.canParse(value) ? new URL(value).origin : value,
        encode: (value) => value,
      }),
    ),
  );

export const pairingSchema = settingsStruct({
  operators: Schema.mutable(
    Schema.Array(Schema.String.check(settingsPattern(/^[UW][A-Z0-9]+$/))),
  )
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(100)),
  urls: Schema.mutable(Schema.Array(pairingOrigin))
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(5)),
});

const userRule = Schema.Union([
  Schema.Literal("*"),
  Schema.String.check(settingsPattern(/^[UW][A-Z0-9]+$/)),
]);

const channelRule = Schema.Union([
  Schema.Literal("*"),
  Schema.String.check(settingsPattern(/^[CGD][A-Z0-9]+$/)),
]);

export const slackAccessSchema = settingsStruct({
  users: Schema.mutable(Schema.Array(userRule)).check(Schema.isMinLength(1)),
  channels: Schema.mutable(Schema.Array(channelRule)).check(
    Schema.isMinLength(1),
  ),
  deniedUsers: Schema.mutable(Schema.Array(userRule)).pipe(settingsDefault([])),
  deniedChannels: Schema.mutable(Schema.Array(channelRule)).pipe(
    settingsDefault([]),
  ),
  replyToDeniedRequests: Schema.optional(Schema.Boolean),
  mentionOnly: Schema.Boolean.pipe(settingsDefault(false)),
  /** Admit verified peer captain bots (`*-captain`); other bots stay rejected. */
  peerCaptains: Schema.optional(Schema.Boolean),
  /** Peer captain turns per thread/hour; absent keeps the default of five. */
  peerTurnsPerHour: Schema.optional(
    Schema.Finite.check(Schema.isInt())
      .check(Schema.isGreaterThanOrEqualTo(0))
      .check(Schema.isLessThanOrEqualTo(600)),
  ),
  /**
   * In these channels, a top-level message whose text contains one of the
   * names starts a conversation like a mention. Absent is off.
   */
  textMentions: Schema.optional(textMentionRuleSchema),
});
