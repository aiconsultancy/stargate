import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { canonicalHttpOrigin, isLoopbackHost } from "../lib/loopback";
import { fold } from "../transports/irc/protocol";
import {
  Effect,
  RegExp as EffectRegExp,
  Predicate,
  Schema,
  SchemaAST,
  SchemaGetter,
  SchemaIssue,
  SchemaTransformation,
} from "effect";

/** Mutable configuration values; reject unknown fields before they can strip. */
export function settingsStruct<const F extends Schema.Struct.Fields>(
  fields: F,
) {
  const mutable = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      Schema.mutableKey(value),
    ]),
  ) as { [K in keyof F]: Schema.mutableKey<F[K]> };

  const keys = new Set(Object.keys(fields));

  const exact = Schema.makeFilter<unknown>(
    (value) => {
      if (!Predicate.isObject(value)) {
        return "Expected an object";
      }

      const extra: string[] = [];

      for (const key in value) {
        if (!keys.has(key)) {
          extra.push(key);
        }
      }

      return extra.length > 0
        ? `Unrecognized key${extra.length === 1 ? "" : "s"}: ${extra.map((key) => JSON.stringify(key)).join(", ")}`
        : undefined;
    },
    { settingsRawDiagnostic: true },
  );

  const shape = Schema.Struct(mutable);

  return Schema.flip(Schema.flip(shape.check(exact)).check(exact));
}

/** Display metadata for a harness whose model is configured outside Stargate. */
export const officerModelSchema = settingsStruct({
  model: Schema.String.check(
    Schema.isMinCodePoints(1),
    Schema.isMaxCodePoints(200),
  ),
  reasoningEffort: Schema.optional(
    Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(64)),
  ),
});

/** Zod records skip only the outer enumerable __proto__ entry, before checking
 * its key or value. Preserve all other keys and unknown nested values.
 */
export function settingsRecord<
  K extends Schema.Record.Key,
  V extends Schema.Constraint,
>(key: K, value: V) {
  return Schema.Unknown.pipe(
    Schema.decodeTo(
      Schema.Unknown,
      SchemaTransformation.transform({
        decode: (input) => {
          if (
            !Predicate.isObject(input) ||
            Array.isArray(input) ||
            !Object.hasOwn(input, "__proto__")
          ) {
            return input;
          }

          const copy = { ...input };
          Reflect.deleteProperty(copy, "__proto__");

          return copy;
        },
        encode: (input) => input,
      }),
    ),
    // Select every raw name, then validate and transform it with the key codec.
    // Native record decoding retains independent key and value diagnostics.
    Schema.decodeTo(
      Schema.Record(Schema.String.pipe(Schema.decodeTo(key)), value).check(
        Schema.isPropertyNames(key),
      ),
    ),
  );
}

/** Zod's plain-object test: a null prototype, or a constructor whose prototype
 * owns `isPrototypeOf`. Every JSON object passes; a `Date` or a class instance
 * does not.
 */
function plainObject(input: unknown) {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    !Predicate.isObject(input)
  ) {
    return false;
  }

  const constructor = input.constructor;

  if (typeof constructor !== "function") {
    return true;
  }

  const prototype: unknown = constructor.prototype;

  return (
    typeof prototype === "object" &&
    prototype !== null &&
    !Array.isArray(prototype) &&
    Object.hasOwn(prototype, "isPrototypeOf")
  );
}

/** A Zod record, which also requires a plain object (see `settingsRecord`). */
export function settingsPlainRecord<
  K extends Schema.Record.Key,
  V extends Schema.Constraint,
>(key: K, value: V) {
  return Schema.Unknown.check(Schema.makeFilter(plainObject)).pipe(
    Schema.decodeTo(settingsRecord(key, value)),
  );
}

/** Legacy defaults bypass the inner decoder and shallow-copy containers.
 * Effect's withDecodingDefaultType rechecks/clones the decoded default, which
 * changes shared nested defaults. Only undefined takes this trusted fallback;
 * every supplied value still passes through the authoritative input codec.
 */
export function settingsDefault<S extends Schema.Constraint>(value: S["Type"]) {
  return (self: S) =>
    Schema.optional(self).pipe(
      Schema.decodeTo(
        Schema.declare<S["Type"]>((_input): _input is S["Type"] => true, {
          toCodecJson: () =>
            new SchemaAST.Link(
              Schema.toType(self).annotate({ default: value }).ast,
              SchemaTransformation.passthrough(),
            ),
        }).annotate({ default: value }),
        {
          decode: SchemaGetter.withDefault(
            Effect.sync(() =>
              Array.isArray(value) || Predicate.isObject(value)
                ? Object.assign(Array.isArray(value) ? [] : {}, value)
                : value,
            ),
          ),
          encode: SchemaGetter.passthrough(),
        },
      ),
    );
}

/** Unknown discriminators retain the configuration field's original path. */
export function settingsDiscriminatedUnion<
  const Key extends string,
  const Members extends readonly (Schema.Constraint & {
    readonly Type: Readonly<Record<Key, PropertyKey>>;
  })[],
>(key: Key, members: Members) {
  const union = Schema.Union(members).pipe(Schema.toTaggedUnion(key));
  const tags = new Set(Object.keys(union.cases));

  const discriminator = Schema.makeFilter<unknown>((value) =>
    Predicate.isObject(value) && !tags.has(String(value[key]))
      ? { path: [key], issue: "Invalid input" }
      : undefined,
  );

  return Schema.Unknown.check(discriminator).pipe(Schema.decodeTo(union));
}

/** A multi-field check can report all contract errors at their original paths. */
export function settingsCheck<T>(
  check: (
    value: T,
    context: {
      addIssue(issue: {
        code: "custom";
        path?: PropertyKey[];
        message?: string;
      }): void;
    },
  ) => void,
) {
  return Schema.makeFilter<T>(
    (value) => {
      const issues: Schema.FilterIssue[] = [];
      check(value, {
        addIssue: ({ path = [], message = "Invalid input" }) => {
          issues.push({ path, issue: message });
        },
      });

      return issues;
    },
    { settingsDiagnostic: true },
  );
}

/** The public error formatter can repeat a custom check after child bounds fail. */
export const settingsRefine = <T>(
  predicate: (value: T) => boolean,
  annotations: Schema.Annotations.Filter,
) => Schema.makeFilter(predicate, { ...annotations, settingsDiagnostic: true });

// Preserve the installed Zod 4.6.7 URL boundary: trim, validate, then remove
// ASCII tab/newline characters without otherwise normalising the spelling.
export const settingsURL = Schema.Trim.check(
  Schema.makeFilter((value) => URL.canParse(value), { message: "Invalid URL" }),
).pipe(
  Schema.decodeTo(
    Schema.String.annotate({ format: "uri" }),
    SchemaTransformation.transform({
      decode: (value) => value.replace(/[\t\n\r]/g, ""),
      encode: (value) => value,
    }),
  ),
);

/** Keep the existing JSON pattern without changing non-Unicode JS semantics. */
export const settingsPattern = (
  pattern: RegExp,
  annotations?: Schema.Annotations.Filter,
) =>
  Schema.isPattern(pattern, {
    toJsonSchema: () => ({ pattern: pattern.source }),
    ...annotations,
  });

/** Preserve the legacy prefix advertisement without changing native checking. */
export const settingsStartsWith = (prefix: string) =>
  Schema.isStartingWith(prefix, {
    toJsonSchema: () => ({
      format: "starts_with",
      pattern: `^${EffectRegExp.escape(prefix)}.*`,
    }),
  });

/** Zod 4.6.7 `z.iso.datetime({ offset: true })`: calendar-checked, seconds
 * required, fractional seconds allowed, `Z` or a `±hh:mm` offset. */
const dateTime =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d)))$/;

export const settingsDateTime = Schema.String.check(
  Schema.isPattern(dateTime, {
    toJsonSchema: () => ({ format: "date-time", pattern: dateTime.source }),
  }),
);

export const settingsUUID = Schema.String.check(
  settingsPattern(
    /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/,
  ),
);

/** Zod 4.6.7 `z.iso.datetime({ offset: true })`: a pattern only, with seconds,
 * any fraction, `Z` or a `±HH:MM` offset.
 */
export const settingsOffsetDatetime = Schema.String.check(
  settingsPattern(
    /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|([+-](?:[01]\d|2[0-3]):[0-5]\d)))$/,
  ),
);

export const settingsEmail = Schema.String.check(
  settingsPattern(
    /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/,
  ),
);

/** Safe, input-free issues for mixed configuration consumers. */
export const settingsIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const absolutePath = Schema.String.check(
  settingsRefine(isAbsolute, { message: "Use an absolute path" }),
);

export const normalisedPath = absolutePath.check(
  settingsRefine((path) => resolve(path) === path, {
    message: "An absolute normalised path is required",
  }),
);

export const normalisedSocketPath = normalisedPath.check(
  settingsPattern(/^\/.+$/),
  settingsRefine((path) => !path.includes("\0"), {
    message: "Socket paths cannot contain NUL",
  }),
);

const envName = Schema.String.check(settingsPattern(/^[A-Z_][A-Z0-9_]*$/));

export { absolutePath, envName };

export const secureLocalOrHttpsURL = settingsURL.check(
  settingsRefine(
    (value) => {
      const url = new URL(value);
      const loopback = isLoopbackHost(url.hostname);

      return (
        (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        !value.includes("?") &&
        !value.includes("#")
      );
    },
    {
      message:
        "Use HTTPS or loopback HTTP without credentials, query, or fragment",
    },
  ),
);

/** Explicit proxy endpoint; the key is an environment reference, never a value. */
export const piProviderSchema = settingsStruct({
  baseURL: secureLocalOrHttpsURL,
  apiKeyEnv: envName,
});

/** Headers that the API client owns or that no proxy needs from config. */
export const reservedAuthenticatedRequestHeaders = new Set([
  "accept",
  "authorization",
  "connection",
  "content-length",
  "content-type",
  "host",
  "transfer-encoding",
]);

export const summaryTimezoneSchema = Schema.String.check(
  settingsRefine(
    (timezone) => {
      try {
        const resolved = new Intl.DateTimeFormat("en", {
          timeZone: timezone,
        }).resolvedOptions();

        return Boolean(resolved.timeZone) && !/^[+-]/.test(timezone);
      } catch {
        return false;
      }
    },
    { message: "Use an IANA timezone such as Europe/Lisbon" },
  ),
);

/** Direct bearer or the enrolled rear admiral's local signing proxy. */
const agentDispatchApiSchema = Schema.Union([
  settingsStruct({ socketPath: absolutePath }),
  settingsStruct({
    /** API origin, optionally ending in `/api`. HTTPS, or HTTP on loopback. */
    baseUrl: secureLocalOrHttpsURL,
    /** Variable holding the rear admiral agent's bearer token. */
    tokenEnv: envName,
    /** Extra headers for private access (for example a zero-trust service token). */
    headersEnv: settingsRecord(
      Schema.String.check(
        settingsPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/),
      ).check(
        settingsRefine(
          (name) =>
            !reservedAuthenticatedRequestHeaders.has(name.toLowerCase()),
          {
            message:
              "This header is set by Stargate; use tokenEnv for the bearer token",
          },
        ),
      ),
      envName,
    ).pipe(settingsDefault({})),
  }),
]);

export const agentDispatchConnections = {
  api: Schema.optional(agentDispatchApiSchema),
  decisionRelay: Schema.optional(
    settingsStruct({ socketPath: normalisedPath }),
  ),
  /** Send resolved decision notices to the recording captain by IRC DM. */
  decisionOutcomeDms: Schema.optional(Schema.Boolean),
};

type DispatchConnections = Schema.Struct.Type<
  typeof agentDispatchConnections
> & {
  enabled: boolean;
};

function needsDispatchApi(config: DispatchConnections): boolean {
  return (
    config.enabled ||
    Boolean(config.decisionOutcomeDms && !config.decisionRelay)
  );
}

export const checkAgentDispatchConnections = settingsCheck<DispatchConnections>(
  (config, context) => {
    if (needsDispatchApi(config) && !config.api) {
      context.addIssue({
        code: "custom",
        path: ["api"],
        message:
          "Issue dispatch or decision outcomes without a relay require an API connection",
      });
    }
  },
);

/** The connection for issues and for decisions without a separate relay. */
export function dispatchPrimaryApi(config: DispatchConnections | undefined) {
  return config && needsDispatchApi(config) ? config.api : undefined;
}

/** An ordinary local signing socket must belong to the dispatching rear admiral. */
export function dispatchTargetIssue(
  target: string | { registration: { id: string; account: string } },
  api: typeof agentDispatchApiSchema.Type | undefined,
  officers: readonly {
    rank: string;
    socketPath?: string | undefined;
    registration?: string | undefined;
    ircNick?: string | undefined;
  }[],
): { code: "custom"; path: string[]; message: string } | undefined {
  if (typeof target === "string") {
    return {
      code: "custom",
      path: ["agentDispatch", "messaging"],
      message: target,
    };
  }

  if (!api || !("socketPath" in api)) {
    return;
  }

  const rear = target.registration;

  const owned = officers.some(
    (officer) =>
      officer.rank === "rearAdmiral" &&
      officer.socketPath === api.socketPath &&
      (officer.registration
        ? officer.registration === rear.id
        : fold(officer.ircNick ?? "") === fold(rear.account)),
  );

  if (!owned) {
    return {
      code: "custom",
      path: ["agentDispatch", "api", "socketPath"],
      message:
        "Use the enrolled rear admiral's signing socket from subspaceAgents",
    };
  }

  return undefined;
}

export const monitoringName = Schema.String.check(
  settingsPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
);

const sentrySourceSchema = settingsStruct({
  type: Schema.Literal("sentry"),
  organization: Schema.String.check(
    settingsPattern(/^[a-z0-9][a-z0-9-]{0,62}$/),
  ),
  project: monitoringName,
  tokenEnv: envName,
  region: Schema.Literals(["us", "de"]).pipe(settingsDefault("us")),
});

const failureThreshold = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 1_000_000 }),
).pipe(settingsDefault(10));

const appInsightsSourceSchema = settingsStruct({
  type: Schema.Literal("application-insights"),
  workspaceId: settingsUUID,
  applicationResourceId: Schema.String.check(
    settingsPattern(
      /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9_.()-]{1,90}\/providers\/Microsoft\.Insights\/components\/[A-Za-z0-9_.()-]{1,100}$/i,
    ),
  ),
  tenantId: settingsUUID,
  clientId: settingsUUID,
  clientSecretEnv: envName,
  failureThreshold,
});

const supabaseSourceSchema = settingsStruct({
  type: Schema.Literal("supabase"),
  projectRef: Schema.String.check(settingsPattern(/^[a-z0-9]{20}$/)),
  tokenEnv: envName,
  failureThreshold,
});

const datadogSourceSchema = settingsStruct({
  type: Schema.Literal("datadog"),
  site: Schema.Literals([
    "datadoghq.com",
    "us3.datadoghq.com",
    "us5.datadoghq.com",
    "datadoghq.eu",
    "ap1.datadoghq.com",
    "ap2.datadoghq.com",
    "uk1.datadoghq.com",
    "ddog-gov.com",
    "us2.ddog-gov.com",
  ]).pipe(settingsDefault("datadoghq.com")),
  tokenEnv: envName,
  index: Schema.optional(monitoringName),
  statusAttribute: Schema.String.check(
    settingsPattern(/^@[A-Za-z0-9_.-]{1,80}$/),
  ).pipe(settingsDefault("@http.status_code")),
  failureThreshold,
});

const moduleSourceSchema = settingsStruct({
  type: Schema.Literal("module"),
  path: normalisedPath,
  options: Schema.optional(Schema.Unknown),
});

const incidentMonitoringSchema = settingsStruct({
  id: monitoringName,
  mode: Schema.Literals(["observe", "file-only", "dispatch"]).pipe(
    settingsDefault("observe"),
  ),
  service: monitoringName,
  environment: monitoringName,
  source: Schema.Union([
    sentrySourceSchema,
    appInsightsSourceSchema,
    supabaseSourceSchema,
    datadogSourceSchema,
    moduleSourceSchema,
  ]),
  pollIntervalSeconds: Schema.Int.check(
    Schema.isBetween({ minimum: 30, maximum: 900 }),
  ).pipe(settingsDefault(120)),
  subspace: Schema.optional(
    settingsStruct({
      api: agentDispatchApiSchema,
      fleet: monitoringName,
      projectId: settingsUUID,
      tracker: monitoringName,
    }),
  ),
});

export type IncidentMonitoringConfig = typeof incidentMonitoringSchema.Type;

export function monitoringCredential(
  source: IncidentMonitoringConfig["source"],
) {
  switch (source.type) {
    case "sentry":
    case "supabase":
    case "datadog":
      return source.tokenEnv;
    case "application-insights":
      return source.clientSecretEnv;
    case "module":
      return;
  }
}

export const incidentMonitoringFields = {
  incidentMonitoring: Schema.optional(
    Schema.Array(incidentMonitoringSchema).check(Schema.isMaxLength(20)),
  ),
};

export function checkIncidentMonitoring(
  watches: readonly IncidentMonitoringConfig[] | undefined,
  dispatch:
    | {
        fleet: string;
        api?: typeof agentDispatchApiSchema.Type | undefined;
        enabled: boolean;
        readyOffers?: boolean | undefined;
      }
    | undefined,
  context: {
    addIssue(issue: {
      code: "custom";
      path: PropertyKey[];
      message: string;
    }): void;
  },
) {
  const watchIds = new Set<string>();

  for (const [index, watch] of (watches ?? []).entries()) {
    const path = ["incidentMonitoring", index];

    if (watchIds.has(watch.id)) {
      context.addIssue({
        code: "custom",
        path: [...path, "id"],
        message: "Incident watch IDs must be unique",
      });
    }

    watchIds.add(watch.id);

    if (watch.mode === "observe") {
      continue;
    }

    const target = watch.subspace;

    if (!target) {
      context.addIssue({
        code: "custom",
        path: [...path, "subspace"],
        message: "Filing incidents requires a Subspace connection and tracker",
      });
    } else if (
      watch.mode === "dispatch" &&
      (!dispatch?.enabled ||
        dispatch.readyOffers === false ||
        dispatch.fleet !== target.fleet ||
        !isDeepStrictEqual(dispatch.api, target.api))
    ) {
      context.addIssue({
        code: "custom",
        path: [...path, "mode"],
        message:
          "Dispatch requires Ready for agents offers using the same Subspace API and fleet",
      });
    }
  }
}

export const dispatchSeconds = (minimum: number, maximum: number) =>
  Schema.Finite.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(minimum))
    .check(Schema.isLessThanOrEqualTo(maximum));

/** Unlisted Subspace agent names match their IRC account. */
export const dispatchCaptainAccounts = (account: typeof Schema.String) =>
  settingsRecord(
    Schema.String.check(settingsPattern(/^[A-Za-z0-9-]{1,64}$/)),
    account,
  ).pipe(settingsDefault({}));

export function checkTeamsProjectOnly(
  value: {
    projectChatAccess?: unknown;
    approvalUsers: readonly string[];
    participants?: unknown;
    designReviews?: unknown;
    access: {
      projectOnly?: boolean | undefined;
      replyToDeniedRequests?: boolean | undefined;
      users: readonly string[];
    };
  },
  context: {
    addIssue(issue: {
      code: "custom";
      path: PropertyKey[];
      message: string;
    }): void;
  },
) {
  if (
    value.access.projectOnly &&
    (value.projectChatAccess === undefined ||
      !value.access.replyToDeniedRequests ||
      value.access.users.length > 0 ||
      value.participants !== undefined ||
      value.approvalUsers.length > 0 ||
      value.designReviews !== undefined)
  ) {
    context.addIssue({
      code: "custom",
      path: ["access", "projectOnly"],
      message:
        "Project-only Teams requires project chat access and denial replies, with no ordinary users, participants or approval routes",
    });
  }

  if (!value.access.projectOnly && value.access.users.length === 0) {
    context.addIssue({
      code: "custom",
      path: ["access", "users"],
      message:
        "Teams requires at least one ordinary user outside project-only mode",
    });
  }
}

export const teamsDesignReview = {
  schema: settingsStruct({
    fleetId: settingsUUID,
    conversation: Schema.String.check(Schema.isBetweenCodePoints(1, 500)),
    relaySocket: absolutePath,
    approvalCards: Schema.optional(Schema.Boolean),
    previewHost: Schema.optional(
      Schema.String.check(
        settingsPattern(/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/u),
      ),
    ),
  }),
  check(
    value: {
      designReviews?: unknown;
      fleetPolicy?: { role: string } | undefined;
      access: { allowInstalledConversations?: boolean | undefined };
    },
    context: {
      addIssue(issue: {
        code: "custom";
        path: PropertyKey[];
        message: string;
      }): void;
    },
  ) {
    if (
      value.access.allowInstalledConversations &&
      value.fleetPolicy?.role !== "rear_admiral"
    ) {
      context.addIssue({
        code: "custom",
        path: ["access", "allowInstalledConversations"],
        message:
          "Installed Teams conversations require a rear admiral registration",
      });
    }

    if (
      value.designReviews !== undefined &&
      value.fleetPolicy?.role !== "rear_admiral"
    ) {
      context.addIssue({
        code: "custom",
        path: ["designReviews"],
        message: "Design reviews require a rear admiral registration",
      });
    }
  },
};

const subspaceLine = (maximum: number) =>
  Schema.Trim.check(Schema.isMinCodePoints(1))
    .check(Schema.isMaxCodePoints(maximum))
    .check(
      settingsRefine((value) => !/\p{Cc}/u.test(value), {
        message: "Use one line without control characters",
      }),
    );

/** Headers the Subspace signing proxy and enrolment set or always drop. */
const reservedSubspaceHeaders = new Set([
  ...reservedAuthenticatedRequestHeaders,
  "cookie",
  "origin",
  "x-subspace-agent",
]);

/** One officer whose Subspace API identity the gateway holds. */
const subspaceOfficerSchema = settingsStruct({
  /** The agent's name in the Subspace API; also its bundle's file name. */
  name: Schema.String.check(settingsPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/)),
  rank: Schema.Literals(["rearAdmiral", "captain"]),
  /** A captain's ship; a rear admiral has none. */
  ship: Schema.optional(subspaceLine(64)),
  model: subspaceLine(100),
  ircNick: Schema.optional(
    Schema.String.check(settingsPattern(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)),
  ),
  /** A registration whose gateway-launched (Claude) backend gets the bridge. */
  registration: Schema.optional(
    Schema.String.check(settingsPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
  ),
  /** Key and certificate; default `<stateDirectory>/<name>.pem`. */
  bundlePath: Schema.optional(normalisedPath),
  /** This officer's signing proxy; absent opens no endpoint for it. */
  socketPath: Schema.optional(normalisedPath),
}).check(
  settingsCheck((officer, context) => {
    if ((officer.rank === "captain") !== (officer.ship !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["ship"],
        message: "A captain needs a ship; a rear admiral has none",
      });
    }
  }),
);

/**
 * Optional Subspace API agent identity (docs/subspace-agents.md): one key
 * per officer, enrolled with the API, and a signing proxy per officer.
 * Absent or `enabled: false` loads, opens and contacts nothing.
 */
export const subspaceAgentsSchema = settingsStruct({
  enabled: Schema.Literal(true),
  api: settingsStruct({
    /**
     * The API's origin, with no path: its routes are `/api/v1/` and `/mcp`.
     * HTTPS, or HTTP on loopback.
     */
    baseUrl: secureLocalOrHttpsURL.check(
      settingsRefine((value) => new URL(value).pathname === "/", {
        message: "Use the API's origin, with no path",
      }),
    ),
    /**
     * The API's public origin (its `AGENT_TOKEN_AUDIENCE`) for `aud`, when
     * Stargate reaches it by another address; defaults to the origin of `baseUrl`.
     */
    audience: Schema.optional(
      Schema.String.check(
        settingsRefine(
          (value) =>
            URL.canParse(value) &&
            /^https?:$/.test(new URL(value).protocol) &&
            new URL(value).origin === value,
          { message: "Use an origin: scheme, host and optional port only" },
        ),
      ),
    ),
    /** Extra headers for private access (for example a zero-trust service token). */
    headersEnv: settingsRecord(
      Schema.String.check(
        settingsPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/),
      ).check(
        settingsRefine(
          (name) => !reservedSubspaceHeaders.has(name.toLowerCase()),
          { message: "Stargate sets or drops this header itself" },
        ),
      ),
      envName,
    ).pipe(settingsDefault({})),
    /** Bound on each upstream request, in seconds. */
    timeoutSeconds: dispatchSeconds(1, 300).pipe(settingsDefault(60)),
  }),
  /** The fleet's one-time enrolment token: a private file or a variable. */
  enrolment: Schema.optional(
    settingsStruct({
      tokenFile: Schema.optional(normalisedPath),
      tokenEnv: Schema.optional(envName),
    }).check(
      settingsCheck((enrolment, context) => {
        if (
          (enrolment.tokenFile === undefined) ===
          (enrolment.tokenEnv === undefined)
        ) {
          context.addIssue({
            code: "custom",
            message: "Set exactly one of tokenFile or tokenEnv",
          });
        }
      }),
    ),
  ),
  /** Key type for new bundles; an existing bundle keeps its own. */
  keyAlgorithm: Schema.Literals(["ed25519", "ecdsa-p256"]).pipe(
    settingsDefault("ed25519"),
  ),
  /** Private (0700) directory for bundles and enrolment records. */
  stateDirectory: Schema.optional(normalisedPath),
  officers: Schema.mutable(Schema.Array(subspaceOfficerSchema))
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(64)),
});

export type SubspaceAgentsConfig = typeof subspaceAgentsSchema.Type;

const projectChatTeamsFiles = settingsStruct({
  graphClientId: settingsUUID,
  driveId: Schema.String.check(settingsPattern(/^[a-zA-Z0-9!_-]{1,256}$/)),
  libraryUrl: Schema.String.check(
    settingsRefine(
      (value) => {
        const url = URL.parse(value);

        return (
          url?.protocol === "https:" &&
          !url.port &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname !== "/"
        );
      },
      { message: "Specify the HTTPS URL of the approved file library" },
    ),
  ),
});

export const projectChatAccess = settingsStruct({
  baseUrl: Schema.String.check(
    settingsRefine(
      (value) => {
        const url = URL.parse(value);

        return (
          url?.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      },
      {
        message:
          "Use an HTTPS project chat API base URL without credentials or a query",
      },
    ),
  ),
  signingKeyPath: absolutePath,
  tokenEnv: Schema.optional(envName),
  managedIdentity: Schema.optional(
    settingsStruct({
      clientId: settingsUUID,
      resource: Schema.String.check(Schema.isMinLength(1)).check(
        Schema.isMaxLength(1024),
      ),
    }),
  ),
  headersEnv: settingsRecord(Schema.String, envName).pipe(settingsDefault({})),
  routes: Schema.mutable(
    Schema.Array(
      settingsStruct({
        conversation: Schema.String.check(Schema.isMinLength(1)).check(
          Schema.isMaxLength(500),
        ),
        id: settingsUUID,
        generation: settingsUUID,
        conversationKind: Schema.optional(Schema.Literal("groupChat")),
        handler: Schema.optional(Schema.Literal("agent")),
        conversational: Schema.optional(Schema.Literal(true)),
        teamsFiles: Schema.optional(projectChatTeamsFiles),
      }).check(
        settingsRefine(
          (route) => {
            const conversational = route.conversational === true;
            const agent = route.handler === "agent";

            return (
              (!(conversational || agent) ||
                route.conversationKind === "groupChat") &&
              !(conversational && agent) &&
              (route.teamsFiles === undefined || conversational || agent)
            );
          },
          {
            message:
              "Choose at most one of conversational or handler on a Teams groupChat route, and set teamsFiles only with one of those options",
          },
        ),
      ),
    ),
  ).check(Schema.isMinLength(1)),
}).check(
  settingsRefine(
    (value) => {
      const conversations = new Set(
        value.routes.map((route) => route.conversation),
      );

      return (
        Boolean(value.tokenEnv) !== Boolean(value.managedIdentity) &&
        conversations.size === value.routes.length &&
        Object.keys(value.headersEnv).every(
          (key) => /^[a-z0-9!#$%&'*+.^_`|~-]+$/i.test(key) && /^x-/i.test(key),
        )
      );
    },
    {
      message:
        "Specify one credential source, custom X- headers and unique conversation routes",
    },
  ),
);

export const officerFleetSocketName = "fleet-api.sock";

export function officerFleetSocketPath(path: string) {
  return join(dirname(path), officerFleetSocketName);
}

type BackendEndpoint = { type: string; url?: string | undefined };

type EngineRegistration = { backend: BackendEndpoint };

type History = { enabled: boolean; socketPath?: string | undefined };

type DashboardSocketConfig = {
  dashboard?: boolean | undefined;
  dashboardSocket?: { path: string } | undefined;
  dataDirectory: string;
};

export function dashboardSocketPath(
  { dashboard, dashboardSocket, dataDirectory }: DashboardSocketConfig,
  base = ".",
) {
  return dashboard
    ? (dashboardSocket?.path ?? resolve(base, dataDirectory, "dashboard.sock"))
    : undefined;
}

type HistoryRegistrations = DashboardSocketConfig & {
  irc: readonly (EngineRegistration & {
    fleetControl?:
      | {
          socketPath: string;
          history?: History | undefined;
        }
      | undefined;
  })[];
  bots: readonly EngineRegistration[];
  teams: readonly (EngineRegistration & { socketPath: string })[];
  subspaceAgents?: SubspaceAgentsConfig | undefined;
};

export const historyConfigCheck = (baseDirectory?: string) =>
  settingsCheck<HistoryRegistrations>((config, context) => {
    const { bots, irc, teams, dashboardSocket, subspaceAgents } = config;

    const enabled = irc.flatMap(({ fleetControl }, index) =>
      fleetControl?.history?.enabled
        ? [{ index, path: fleetControl.history.socketPath }]
        : [],
    );

    if (enabled.length === 0) {
      return;
    }

    const officers = subspaceAgents?.enabled ? subspaceAgents.officers : [];
    const dashboardPath = dashboardSocketPath(config, baseDirectory);

    const lockedPaths = [
      ...irc.flatMap(({ fleetControl }) => fleetControl?.socketPath ?? []),
      ...teams.map(({ socketPath }) => socketPath),
      ...officers.flatMap(({ socketPath }) =>
        socketPath ? [socketPath, officerFleetSocketPath(socketPath)] : [],
      ),
      ...(dashboardPath && dashboardSocket ? [dashboardPath] : []),
      ...enabled.flatMap(({ path }) => path ?? []),
    ];

    const privatePath = dashboardSocket ? undefined : dashboardPath;
    const sockets = new Set(privatePath ? [privatePath] : []);
    const paths = lockedPaths.flatMap((path) => [path, `${path}.lock`]);

    for (const path of paths) {
      if (sockets.has(path)) {
        context.addIssue({
          code: "custom",
          message: `Multiple configured sockets or startup locks use ${path}`,
        });
      }

      sockets.add(path);
    }

    const engines = [...irc, ...bots, ...teams].map(({ backend }) =>
      backend.type === "opencode" && backend.url
        ? canonicalHttpOrigin(backend.url)
        : undefined,
    );

    for (const { index } of enabled) {
      const engine = engines[index];

      if (engine && engines.indexOf(engine) !== engines.lastIndexOf(engine)) {
        context.addIssue({
          code: "custom",
          path: ["irc", index, "fleetControl", "history"],
          message:
            "An IRC registration with a history socket needs its own OpenCode engine",
        });
      }
    }
  });
