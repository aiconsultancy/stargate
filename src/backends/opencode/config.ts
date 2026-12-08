import { isDeepStrictEqual } from "node:util";
import { Schema } from "effect";
import {
  absolutePath,
  envName,
  settingsDefault,
  settingsPattern,
  settingsRecord,
  settingsRefine,
  settingsStruct,
  settingsURL,
} from "../../config/settings-schema";

export const opencodeBackendSchema = settingsStruct({
  type: Schema.Literal("opencode"),
  url: settingsURL.check(
    settingsRefine(
      (value) => ["http:", "https:"].includes(new URL(value).protocol),
      { message: "Invalid input" },
    ),
  ),
  directory: absolutePath,
  headersEnv: settingsRecord(Schema.String, envName).pipe(settingsDefault({})),
  sessionID: Schema.optional(
    Schema.String.check(Schema.isMaxCodePoints(256)).check(
      settingsPattern(/^ses_[A-Za-z0-9]+$/),
    ),
  ),
  agent: Schema.optional(Schema.String.check(Schema.isMinCodePoints(1))),
  enforcePermissions: Schema.optional(Schema.Boolean),
  quotaNoticeAfterMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 3_600_000 })),
  ),
  model: Schema.optional(
    settingsStruct({
      providerID: Schema.String.check(Schema.isMinCodePoints(1)),
      id: Schema.String.check(Schema.isMinCodePoints(1)),
    }),
  ),
  permissions: Schema.mutable(
    Schema.Array(
      settingsStruct({
        action: Schema.String.check(Schema.isMinCodePoints(1)),
        resource: Schema.String.check(Schema.isMinCodePoints(1)),
        effect: Schema.Literals(["allow", "deny", "ask"]),
      }),
    ),
  ).pipe(settingsDefault([{ action: "*", resource: "*", effect: "deny" }])),
});

export const participantBackendSchema = settingsStruct({
  url: opencodeBackendSchema.fields.url,
  directory: opencodeBackendSchema.fields.directory,
  headersEnv: opencodeBackendSchema.fields.headersEnv,
  agent: opencodeBackendSchema.fields.agent,
  model: opencodeBackendSchema.fields.model,
  quotaNoticeAfterMs: opencodeBackendSchema.fields.quotaNoticeAfterMs,
});

export function participantBackend(
  backend: typeof participantBackendSchema.Type,
  issueIntake: boolean,
): typeof opencodeBackendSchema.Type {
  return {
    ...backend,
    type: "opencode",
    enforcePermissions: true,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...(issueIntake
        ? [
            {
              action: "issue_intake_submit_for_review",
              resource: "*",
              effect: "allow" as const,
            },
          ]
        : []),
    ],
  };
}

type Rule = {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
};

const browserGrants = [
  { action: "browser", resource: "*", effect: "allow" },
  { action: "skill", resource: "browser", effect: "allow" },
] as const;

function matches(input: string, pattern: string, flags = "is") {
  const escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
    .replace(/ \.\*$/, "( .*)?");

  return new RegExp(`^${escaped}$`, flags).test(input);
}

export function pinnedPermissionState(
  expected: readonly Rule[],
  actual: readonly Rule[] | undefined,
) {
  if (isDeepStrictEqual(actual, expected)) {
    return "commissioned";
  }

  // Only accept attachment rules that the commissioned policy already allows.
  // A later matching restriction can override an earlier wildcard browser grant.
  const browser = expected.findLast((rule) => matches("browser", rule.action));

  const skill = expected.findLast(
    (rule) =>
      matches("skill", rule.action) && matches("browser", rule.resource),
  );

  if (
    browser?.action !== "browser" ||
    browser.resource !== "*" ||
    browser.effect !== "allow" ||
    skill?.effect !== "allow" ||
    !matches("skill", skill.action, "s") ||
    !matches("browser", skill.resource, "s")
  ) {
    return "mismatch";
  }

  // OpenCode 2.3.2 strips its two exact allows, then appends both on attach.
  const detached = expected.filter(
    (rule) =>
      !browserGrants.some(
        (grant) =>
          rule.effect === grant.effect &&
          rule.action === grant.action &&
          rule.resource === grant.resource,
      ),
  );

  if (isDeepStrictEqual(actual, detached)) {
    return "browser-detached";
  }

  return isDeepStrictEqual(actual, [...detached, ...browserGrants])
    ? "browser-attached"
    : "mismatch";
}
