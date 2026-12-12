import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Schema, SchemaTransformation } from "effect";
import {
  claudeBackendSchema,
  claudeToolNames,
} from "../backends/claude/config";
import { codexBackendSchema } from "../backends/codex/config";
import { participantBackendSchema } from "../backends/opencode/config";
import { captainPostSchema } from "../coordination/captain/config";
import { cronjobsSchema } from "../automation/cron/config";
import { healthConfigSchema } from "../observability/health/config";
import { crewActivitySchema } from "../chat/activity/activity";
import { apiV1ConfigSchema } from "../observability/dashboard/api/v1/config";
import { validateFleetPermissions } from "../coordination/fleet/permissions";
import { fleetPolicySchema } from "../coordination/fleet/fleet-policy";
import { historyConfigCheck } from "../coordination/fleet/protocol";
import {
  createIrcConfig,
  ircAccount,
  ircChannel,
} from "../transports/irc/config";
import { fold, widestFold } from "../transports/irc/protocol";
import { maintenanceSchema } from "../automation/maintenance/nightly/config";
import {
  notifyConfigError,
  notifySchema,
} from "../notifications/ingest/config";
import {
  piCrewBackendSchema,
  piDurableBackendSchema,
} from "../backends/pi/config";
import {
  quotaWatchSchema,
  usageGuardSchema,
} from "../backends/quota/quota-watch";
import { decodeSettings } from "./settings-errors";
import {
  type SubspaceAgentsConfig,
  absolutePath,
  agentDispatchConnections,
  checkAgentDispatchConnections,
  checkIncidentMonitoring,
  checkTeamsProjectOnly,
  dispatchCaptainAccounts,
  dispatchPrimaryApi,
  dispatchSeconds,
  dispatchTargetIssue,
  envName,
  incidentMonitoringFields,
  officerFleetSocketName,
  officerFleetSocketPath,
  officerModelSchema,
  projectChatAccess,
  settingsCheck,
  settingsDefault,
  settingsPattern,
  settingsRecord,
  settingsRefine,
  settingsStruct,
  settingsUUID,
  subspaceAgentsSchema,
  summaryTimezoneSchema,
  teamsDesignReview,
} from "./settings-schema";
import { transcriptionSchema } from "../chat/transcription/config";
import { pairingSchema, slackAccessSchema } from "./slack-settings";
import { waitingSchema } from "./waiting";

import { type BackendConfig, backendSchema } from "../backends/config";

export {
  dashboardSocketPath,
  dispatchPrimaryApi,
  type SubspaceAgentsConfig,
  subspaceAgentsSchema,
} from "./settings-schema";

export { piCrewBackendSchema, piDurableBackendSchema };

export { claudeBackendSchema, claudeToolNames };

export { codexBackendSchema };

const slackParticipants = settingsStruct({
  users: Schema.mutable(
    Schema.Array(Schema.String.check(settingsPattern(/^[UW][A-Z0-9]+$/))),
  ).check(Schema.isMinLength(1)),
  channels: Schema.mutable(
    Schema.Array(Schema.String.check(settingsPattern(/^[CG][A-Z0-9]+$/))),
  ).check(Schema.isMinLength(1)),
  backend: participantBackendSchema,
  issueIntake: Schema.Boolean.pipe(settingsDefault(false)),
});

export const botSchema = settingsStruct({
  id: Schema.String.check(settingsPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
  displayName: Schema.optional(
    Schema.Trim.check(Schema.isMinCodePoints(1)).check(
      Schema.isMaxCodePoints(100),
    ),
  ),
  slack: settingsStruct({
    steerThreadFollowUps: Schema.Boolean.pipe(settingsDefault(false)),
    inboundReactions: Schema.Boolean.pipe(settingsDefault(false)),
    appId: Schema.String.check(settingsPattern(/^A[A-Z0-9]+$/)),
    appTokenEnv: envName,
    botTokenEnv: envName,
  }),
  access: slackAccessSchema,
  backend: backendSchema,
  participants: Schema.optional(slackParticipants),
  projectChatAccess: Schema.optional(projectChatAccess),
  /** Read-only health reporting; remote health uses a cached snapshot only. */
  health: Schema.optional(healthConfigSchema),
  /** Opt-in Slack configuration buttons; typed commands remain the default. */
  configPanelEnabled: Schema.Boolean.pipe(settingsDefault(false)),
  cronjobs: Schema.optional(cronjobsSchema),
  /** Captain `stargate_post` to allowed channels; absent is off. */
  captainPost: Schema.optional(captainPostSchema),
  pairing: Schema.optional(pairingSchema),
  threadContext: Schema.Boolean.pipe(settingsDefault(false)),
  /** Follow an untagged reply when Slack history proves this bot already replied. */
  resumeSlackThreads: Schema.optional(Schema.Boolean),
  /** Acknowledge a human Slack message while its turn runs. */
  slackReadReceipts: Schema.optional(Schema.Boolean),
  /** Speech-to-text for accepted audio and video messages; absent is off. */
  transcription: Schema.optional(transcriptionSchema),
  waiting: waitingSchema.pipe(
    settingsDefault({ delayMs: 5000, intervalMs: 10_000 }),
  ),
  crewActivity: crewActivitySchema.pipe(
    settingsDefault({
      detail: "off",
    }),
  ),
  concurrency: Schema.Finite.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1))
    .check(Schema.isLessThanOrEqualTo(32))
    .pipe(settingsDefault(4)),
  turnTimeoutMs: Schema.Finite.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1000))
    .check(Schema.isLessThanOrEqualTo(3_600_000))
    .pipe(settingsDefault(1_800_000)),
}).check(
  settingsRefine(
    (bot) =>
      !bot.projectChatAccess?.routes.some(
        (route) => route.conversationKind === "groupChat",
      ),
    { message: "Shared project chat routes require a Teams registration" },
  ),
  settingsRefine(
    (bot) =>
      !bot.participants ||
      (!bot.access.users.includes("*") &&
        !bot.participants.users.some((user) =>
          bot.access.users.includes(user),
        ) &&
        (bot.backend.type !== "opencode" ||
          new URL(bot.backend.url).origin !==
            new URL(bot.participants.backend.url).origin)),
    {
      message:
        "Slack participants require disjoint operator users and a separate OpenCode engine.",
    },
  ),
);

export {
  defaultAllCallWords,
  ircFeatureDefaults,
} from "../transports/irc/config";

export const { ircSchema, ircFeedbackDefaults, effectiveIrcConfig } =
  createIrcConfig({
    backendSchema,
    transcriptionSchema,
    validateFleetPermissions,
  });

export type IrcConfig = typeof ircSchema.Type;

export type EffectiveIrcConfig = ReturnType<typeof effectiveIrcConfig>;

export const agentDispatchDefaults = {
  pollIntervalSeconds: 120,
  answerTimeoutSeconds: 300,
  retryLadderSeconds: [3600, 10_800, 21_600, 43_200],
} as const;

const summaryRegistration = Schema.String.check(
  settingsPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/),
);

const summaryDestinationSchema = Schema.Union([
  settingsStruct({
    type: Schema.Literal("slack"),
    registration: summaryRegistration,
    channel: Schema.String.check(settingsPattern(/^[CG][A-Z0-9]{2,31}$/u)),
  }),
  settingsStruct({
    type: Schema.Literal("teams"),
    registration: summaryRegistration,
    channel: Schema.String.check(
      settingsPattern(/^19:[A-Za-z0-9_.=+%-]+@thread\.(?:v2|tacv2)$/u),
    ).check(Schema.isMaxCodePoints(500)),
  }),
]);

export type SummaryDestination = typeof summaryDestinationSchema.Type;

const morningSummarySchema = Schema.Union([
  Schema.Boolean,
  settingsStruct({
    channel: Schema.optional(ircChannel),
    timezone: Schema.optional(summaryTimezoneSchema),
    destination: Schema.optional(summaryDestinationSchema),
    scope: Schema.optional(Schema.Literal("initiative")),
    socketPath: Schema.optional(absolutePath),
  }),
]);

/** Outbound Subspace polling on the rear admiral's gateway. See docs/agent-dispatch.md. */
export const agentDispatchSchema = settingsStruct({
  enabled: Schema.Boolean.pipe(settingsDefault(false)),
  /** Fleet slug or UUID in the Subspace API. */
  fleet: Schema.String.check(
    settingsPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/),
  ),
  ...agentDispatchConnections,
  readyOffers: Schema.optional(Schema.Boolean),
  morningSummary: Schema.optional(morningSummarySchema),
  messaging: settingsStruct({
    /** IRC is the only messaging system today. */
    type: Schema.Literal("irc").pipe(settingsDefault("irc")),
    /** The rear admiral's IRC registration ID. */
    registration: Schema.String.check(
      settingsPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    ),
    /** Defaults to the registration's fleetChannels.command. */
    channel: Schema.optional(ircChannel),
  }),
  /** Omitted preserves legacy notices, null switches assigned work off. */
  assignmentRequests: Schema.optional(
    Schema.NullOr(
      settingsStruct({
        reminderSeconds: dispatchSeconds(3600, 604_800).pipe(
          settingsDefault(86_400),
        ),
        shipChannels: settingsRecord(ircAccount, ircChannel),
        commentReplyWake: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  captainAccounts: dispatchCaptainAccounts(ircAccount),
  pollIntervalSeconds: dispatchSeconds(30, 3600).pipe(
    settingsDefault(agentDispatchDefaults.pollIntervalSeconds),
  ),
  answerTimeoutSeconds: dispatchSeconds(60, 3600).pipe(
    settingsDefault(agentDispatchDefaults.answerTimeoutSeconds),
  ),
  /** Waits between rounds; there is one more round than entries. */
  retryLadderSeconds: Schema.mutable(Schema.Array(dispatchSeconds(60, 604_800)))
    .check(Schema.isMaxLength(10))
    .pipe(settingsDefault([...agentDispatchDefaults.retryLadderSeconds])),
}).check(checkAgentDispatchConnections);

export type AgentDispatchConfig = typeof agentDispatchSchema.Type;

export function agentDispatchActive(
  config: AgentDispatchConfig | undefined,
): config is AgentDispatchConfig &
  ({ enabled: true } | { decisionOutcomeDms: true }) {
  return config?.enabled === true || config?.decisionOutcomeDms === true;
}

/** The rear admiral registration and channel that dispatch uses, or why not. */
export function agentDispatchTarget(
  dispatch: AgentDispatchConfig,
  irc: readonly IrcConfig[],
): { registration: IrcConfig; channel: string } | string {
  const registration = irc.find(
    (entry) => entry.id === dispatch.messaging.registration,
  );

  if (!registration) {
    return "Agent dispatch messaging.registration must name an IRC registration";
  }

  if (registration.fleetPolicy?.role !== "rear_admiral") {
    return "Agent dispatch runs only on a rear admiral's IRC registration (fleetPolicy.role rear_admiral)";
  }

  if (
    dispatch.enabled &&
    dispatch.assignmentRequests?.commentReplyWake &&
    !registration.audit
  ) {
    return "Agent dispatch comment replies require the rear admiral's IRC audit channel";
  }

  const channel =
    dispatch.messaging.channel ?? registration.fleetChannels?.command;

  if (!channel) {
    return "Set agent dispatch messaging.channel or the registration's fleetChannels.command";
  }

  const joined = effectiveIrcConfig(registration).channels.find(
    (name) => fold(name) === fold(channel),
  );

  if (!joined) {
    return "The agent dispatch channel must be one of the rear admiral registration's channels";
  }

  return { registration, channel: joined };
}

/** Recognise the installer metadata or the standard Starbase name. */
export function morningSummaryChannel(
  dispatch: AgentDispatchConfig,
  target: Exclude<ReturnType<typeof agentDispatchTarget>, string>,
) {
  const options = dispatch.morningSummary;

  const channel =
    (typeof options === "object" ? options.channel : undefined) ??
    target.registration.fleetChannels?.home ??
    `#${dispatch.fleet}-starbase`;

  return effectiveIrcConfig(target.registration).channels.find(
    (name) =>
      fold(name) === fold(channel) &&
      fold(name) !== fold(target.channel) &&
      (!target.registration.audit ||
        fold(name) !== fold(target.registration.audit.channel)),
  );
}

/**
 * The file name of an officer's Fleet API socket, in its socket directory.
 * Not `fleet.sock`: that is Fleet Control's socket (docs/fleet-tools.md).
 */
export { officerFleetSocketName } from "./settings-schema";

/**
 * Each officer's read-only Fleet API socket (docs/api.md#officers): beside
 * its Subspace socket, for every officer that has one. None when the section
 * is absent or disabled.
 */
export function officerFleetSockets(
  section: SubspaceAgentsConfig | undefined,
): { officer: string; socketPath: string }[] {
  return section?.enabled
    ? section.officers.flatMap((officer) =>
        officer.socketPath
          ? [
              {
                officer: officer.name,
                socketPath: officerFleetSocketPath(officer.socketPath),
              },
            ]
          : [],
      )
    : [];
}

/** A section, of any content, that does not say `enabled: true`. */
const switchedOff = (input: unknown) =>
  typeof input === "object" &&
  input !== null &&
  !Array.isArray(input) &&
  (!("enabled" in input) || input.enabled === false);

/**
 * A section without `enabled: true` is the same as none: its other keys are
 * not validated, and it decodes to undefined, so adding, changing or removing
 * a switched-off section changes nothing, a reload included.
 */
export const subspaceAgentsSection = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.Unknown,
    SchemaTransformation.transform({
      decode: (input) => (switchedOff(input) ? undefined : input),
      encode: (input) => input,
    }),
  ),
  Schema.decodeTo(Schema.UndefinedOr(subspaceAgentsSchema)),
);

const repeated = (values: readonly string[]) =>
  new Set(values).size !== values.length;

/** Cross-checks of an enabled section; a disabled one names nothing that must exist. */
function subspaceAgentsIssues(
  section: SubspaceAgentsConfig,
  registrations: readonly { id: string; backend: BackendConfig }[],
): [PropertyKey[], string][] {
  const issues: [PropertyKey[], string][] = [];
  const officers = section.officers;

  if (repeated(officers.map((officer) => officer.name.toLowerCase()))) {
    issues.push([["officers"], "Officer names must be unique"]);
  }

  if (repeated(officers.flatMap((officer) => officer.bundlePath ?? []))) {
    issues.push([["officers"], "Each officer needs its own bundlePath"]);
  }

  if (
    repeated(
      officers.flatMap((officer) =>
        officer.socketPath ? [dirname(officer.socketPath)] : [],
      ),
    )
  ) {
    issues.push([
      ["officers"],
      "Each officer's socketPath needs its own directory",
    ]);
  }

  if (repeated(officers.flatMap((officer) => officer.registration ?? []))) {
    issues.push([["officers"], "A registration can belong to one officer"]);
  }

  for (const [index, officer] of officers.entries()) {
    if (
      officer.socketPath &&
      basename(officer.socketPath) === officerFleetSocketName
    ) {
      issues.push([
        ["officers", index, "socketPath"],
        `${officerFleetSocketName} is the officer's Fleet API socket; give the Subspace socket another name, such as api.sock`,
      ]);
    }
  }

  for (const [index, officer] of officers.entries()) {
    if (officer.registration === undefined) {
      continue;
    }

    const backend = registrations.find(
      (registration) => registration.id === officer.registration,
    )?.backend;

    if (!backend) {
      issues.push([
        ["officers", index, "registration"],
        "Name a Slack, IRC or Teams registration",
      ]);
    } else if (backend.type === "claude" && !officer.socketPath) {
      issues.push([
        ["officers", index, "socketPath"],
        "A Claude officer needs socketPath for its MCP bridge",
      ]);
    } else if (backend.type === "claude" && backend.mcpServers?.["subspace"]) {
      issues.push([
        ["officers", index, "registration"],
        "Remove the registration's own subspace MCP server; Stargate adds it",
      ]);
    }
  }

  return issues;
}

const teamsChannel = Schema.String.check(Schema.isMinCodePoints(1)).check(
  Schema.isMaxCodePoints(1024),
);

const teamsParticipantChannel = teamsChannel.check(
  settingsRefine((scope) => scope !== "*", {
    message: "Specify the exact Teams conversation or channel ID",
  }),
);

/** Bot Framework transport: exact sender IDs, no credential values in config. */
export const teamsSchema = settingsStruct({
  designReviews: Schema.optional(teamsDesignReview.schema),
  projectChatAccess: Schema.optional(projectChatAccess),
  followUpTimers: Schema.optional(Schema.Boolean),
  livePresence: Schema.optional(Schema.Boolean),
  incomingImages: Schema.optional(Schema.Boolean),
  attachmentFileHosts: Schema.optional(
    Schema.Array(
      Schema.String.check(
        settingsPattern(
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.sharepoint\.com$/,
        ),
      ),
    ).check(Schema.isMaxLength(4)),
  ),
  id: Schema.String.check(settingsPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
  displayName: Schema.optional(
    Schema.String.check(Schema.isMinCodePoints(1)).check(
      Schema.isMaxCodePoints(100),
    ),
  ),
  botClientId: settingsUUID,
  tenantId: settingsUUID,
  socketPath: absolutePath,
  access: settingsStruct({
    allowInstalledConversations: Schema.optional(Schema.Boolean),
    allowUnmentionedConversations: Schema.optional(Schema.Boolean),
    projectOnly: Schema.optional(Schema.Boolean),
    replyToDeniedRequests: Schema.optional(Schema.Boolean),
    users: Schema.mutable(Schema.Array(settingsUUID)),
    channels: Schema.mutable(Schema.Array(teamsChannel)).pipe(
      settingsDefault([]),
    ),
    deniedUsers: Schema.mutable(
      Schema.Array(Schema.Union([settingsUUID, Schema.Literal("*")])),
    ).pipe(settingsDefault([])),
    deniedChannels: Schema.mutable(Schema.Array(teamsChannel)).pipe(
      settingsDefault([]),
    ),
  }),
  backend: backendSchema,
  participants: Schema.optional(
    settingsStruct({
      users: Schema.mutable(Schema.Array(settingsUUID)).check(
        Schema.isMinLength(1),
      ),
      channels: Schema.mutable(Schema.Array(teamsParticipantChannel)).check(
        Schema.isMinLength(1),
      ),
      backend: participantBackendSchema,
      issueIntake: Schema.Boolean.pipe(settingsDefault(false)),
    }),
  ),
  officerModel: Schema.optional(officerModelSchema),
  fleetPolicy: Schema.optional(fleetPolicySchema),
  approvalUsers: Schema.mutable(Schema.Array(settingsUUID)).pipe(
    settingsDefault([]),
  ),
  approvalTTLms: Schema.Finite.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1000))
    .check(Schema.isLessThanOrEqualTo(3_600_000))
    .pipe(settingsDefault(600_000)),
  waiting: waitingSchema.pipe(
    settingsDefault({ delayMs: 5000, intervalMs: 10_000 }),
  ),
  crewActivity: crewActivitySchema.pipe(settingsDefault({ detail: "off" })),
  concurrency: Schema.Finite.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1))
    .check(Schema.isLessThanOrEqualTo(32))
    .pipe(settingsDefault(1)),
  turnTimeoutMs: Schema.Finite.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(1000))
    .check(Schema.isLessThanOrEqualTo(3_600_000))
    .pipe(settingsDefault(1_800_000)),
}).check(
  settingsCheck((value, context) => {
    teamsDesignReview.check(value, context);

    checkTeamsProjectOnly(value, context);

    const operatorUsers = new Set(
      value.access.users.map((user) => user.toLowerCase()),
    );

    if (
      value.participants?.users.some((user) =>
        operatorUsers.has(user.toLowerCase()),
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["participants", "users"],
        message: "Teams participants require disjoint operator users.",
      });
    }

    if (
      value.approvalUsers.some((user) => !value.access.users.includes(user))
    ) {
      context.addIssue({
        code: "custom",
        message: "Approval users must be allowed human users",
      });
    }

    if (
      (value.approvalUsers.length > 0 && value.backend.type !== "opencode") ||
      (value.followUpTimers &&
        (value.backend.type !== "opencode" || !value.backend.sessionID))
    ) {
      context.addIssue({
        code: "custom",
        message: value.followUpTimers
          ? "Teams follow-up timers require a pinned OpenCode session"
          : "Teams approvals require OpenCode",
      });
    }
  }),
);

export type TeamsConfig = typeof teamsSchema.Type;

/** Registration IDs: Slack bots, IRC captains and `<irc id>-<crew id>`. */
export function registrationIds(config: {
  bots: readonly { id: string }[];
  irc: readonly IrcConfig[];
  teams?: readonly { id: string }[];
}) {
  return [
    ...config.bots.map((bot) => bot.id),
    ...(config.teams ?? []).map((team) => team.id),
    ...config.irc.flatMap((irc) => [
      irc.id,
      ...irc.crew.map((member) => `${irc.id}-${member.id}`),
    ]),
  ];
}

/** Pinned captain sessions of every transport. */
export function pinnedSessionIDs(config: {
  bots: readonly BotConfig[];
  irc: readonly IrcConfig[];
  teams?: readonly TeamsConfig[];
}) {
  return [
    ...new Set(
      [...config.bots, ...config.irc, ...(config.teams ?? [])].flatMap(
        (registration) =>
          registration.backend.type === "opencode" &&
          registration.backend.sessionID !== undefined
            ? [registration.backend.sessionID]
            : [],
      ),
    ),
  ];
}

const configFields = settingsStruct({
  dataDirectory: Schema.String.pipe(settingsDefault(".stargate")),
  /** Opt in to the private-network Fleet API; see docs/api.md. */
  api: Schema.optional(apiV1ConfigSchema),
  notify: Schema.optional(notifySchema),
  /** Serve the read-only fleet dashboard on `<dataDirectory>/dashboard.sock`. */
  dashboard: Schema.optional(Schema.Boolean),
  /** Explicit operator-group socket; the private default is unchanged. */
  dashboardSocket: Schema.optional(
    settingsStruct({
      path: absolutePath.check(
        settingsRefine((path) => resolve(path) === path, {
          message: "An absolute normalised socket path is required",
        }),
      ),
      groupAccess: Schema.Literal(true),
    }),
  ),
  bots: Schema.mutable(Schema.Array(botSchema)).pipe(settingsDefault([])),
  notifications: settingsStruct({
    updateNotice: Schema.Boolean.pipe(settingsDefault(false)),
  }).pipe(settingsDefault({ updateNotice: false })),
  /** IRCv3 registrations, independent of Slack; see docs/irc.md. */
  irc: Schema.mutable(Schema.Array(ircSchema)).pipe(settingsDefault([])),
  teams: Schema.mutable(Schema.Array(teamsSchema)).pipe(settingsDefault([])),
  /** Nightly self-update and host maintenance; see docs/maintenance.md. */
  maintenance: Schema.optional(maintenanceSchema),
  /** Read subscription quota and announce changes to crew availability. */
  quotaWatch: Schema.optional(quotaWatchSchema),
  usageGuard: Schema.optional(usageGuardSchema),
  /** Rear admiral agent dispatch from Subspace issues; off by default. */
  agentDispatch: Schema.optional(agentDispatchSchema),
  ...incidentMonitoringFields,
  /** Officers' Subspace API keys and signing proxy; absent by default. */
  subspaceAgents: Schema.optional(subspaceAgentsSection),
});

function summaryDestinationAvailable(
  destination: SummaryDestination,
  bots: readonly BotConfig[],
  teams: readonly TeamsConfig[],
) {
  const { registration, channel } = destination;

  if (destination.type === "slack") {
    const access = bots.find((bot) => bot.id === registration)?.access;

    return Boolean(
      access &&
      (access.channels.includes(channel) || access.channels.includes("*")) &&
      !access.deniedChannels.includes(channel) &&
      !access.deniedChannels.includes("*"),
    );
  }

  const access = teams.find((team) => team.id === registration)?.access;

  return Boolean(
    access &&
    (access.channels.includes(channel) || access.allowInstalledConversations) &&
    !access.deniedChannels.includes(channel),
  );
}

const checkDispatchConfiguration = settingsCheck<typeof configFields.Type>(
  ({ agentDispatch, bots, irc, subspaceAgents, teams }, context) => {
    const summary = agentDispatch?.morningSummary;

    const initiativeUpdates =
      typeof summary === "object" && summary.scope === "initiative";

    if (
      !agentDispatch ||
      (!agentDispatchActive(agentDispatch) && !initiativeUpdates)
    ) {
      return;
    }

    const target = agentDispatchTarget(agentDispatch, irc);

    const connection =
      dispatchPrimaryApi(agentDispatch) ??
      (initiativeUpdates ? agentDispatch.api : undefined);

    const officers = subspaceAgents?.officers ?? [];
    const issue = dispatchTargetIssue(target, connection, officers);

    if (issue) {
      context.addIssue(issue);
    }

    if (
      typeof target !== "string" &&
      summary !== undefined &&
      summary !== false &&
      !initiativeUpdates &&
      (!connection || !morningSummaryChannel(agentDispatch, target))
    ) {
      context.addIssue({
        code: "custom",
        path: ["agentDispatch", "morningSummary"],
        message:
          "Morning summary requires the main API connection and a joined Starbase channel distinct from command and audit",
      });
    }

    const destination =
      typeof summary === "object" ? summary.destination : undefined;

    if (
      initiativeUpdates &&
      (destination ||
        (!summary.socketPath && !(connection && "socketPath" in connection)))
    ) {
      context.addIssue({
        code: "custom",
        path: ["agentDispatch", "morningSummary"],
        message:
          "Initiative updates require a signed API socket and publish to Subspace only",
      });
    }

    if (destination && !summaryDestinationAvailable(destination, bots, teams)) {
      context.addIssue({
        code: "custom",
        path: ["agentDispatch", "morningSummary", "destination"],
        message:
          "Morning summary requires a matching registration that allows its destination",
      });
    }
  },
);

const configCheck = (liveNotificationPolicy = false) =>
  settingsCheck<typeof configFields.Type>(
    (
      {
        bots,
        irc,
        teams,
        maintenance,
        quotaWatch,
        dashboard,
        dashboardSocket,
        notify,
        api,
        agentDispatch,
        incidentMonitoring,
        subspaceAgents,
      },
      context,
    ) => {
      checkIncidentMonitoring(incidentMonitoring, agentDispatch, context);

      if (subspaceAgents?.enabled) {
        for (const [path, message] of subspaceAgentsIssues(subspaceAgents, [
          ...bots,
          ...irc,
          ...teams,
        ])) {
          context.addIssue({
            code: "custom",
            path: ["subspaceAgents", ...path],
            message,
          });
        }
      }

      if (notify) {
        const message = notifyConfigError(
          notify,
          bots,
          api?.listen,
          liveNotificationPolicy,
        );

        if (message) {
          context.addIssue({ code: "custom", path: ["notify"], message });
        }
      }

      if (dashboardSocket && dashboard !== true) {
        context.addIssue({
          code: "custom",
          path: ["dashboardSocket"],
          message: "A shared dashboard socket requires dashboard: true",
        });
      }

      if (bots.length + irc.length + teams.length === 0) {
        context.addIssue({
          code: "custom",
          path: ["bots"],
          message: "Configure at least one Slack, Teams or IRC registration",
        });
      }

      const ids = registrationIds({ bots, irc, teams });

      if (new Set(ids).size !== ids.length) {
        context.addIssue({
          code: "custom",
          message: "Duplicate registration ID across bots, irc and IRC crew",
        });
      }

      const operatorOrigins = new Set(
        [
          ...bots,
          ...irc,
          ...teams,
          ...irc.flatMap((ship) => ship.crew),
        ].flatMap(({ backend }) =>
          backend.type === "opencode" ? [new URL(backend.url).origin] : [],
        ),
      );

      for (const [transport, registrations] of [
        ["bots", bots],
        ["teams", teams],
      ] as const) {
        for (const [index, registration] of registrations.entries()) {
          if (
            registration.participants &&
            operatorOrigins.has(
              new URL(registration.participants.backend.url).origin,
            )
          ) {
            context.addIssue({
              code: "custom",
              path: [transport, index, "participants", "backend", "url"],
              message:
                "Participant engines cannot be used by operator registrations.",
            });
          }
        }
      }

      // One Slack bot and one IRC captain may share a pin: each delivers only
      // Replies attributed to its own native inputs. Same-transport pins stay
      // Unique, so one queue never owns another's cursor.
      const ircPins = irc.flatMap((registration) =>
        registration.backend.type === "opencode" &&
        registration.backend.sessionID !== undefined
          ? [registration.backend.sessionID]
          : [],
      );

      if (new Set(ircPins).size !== ircPins.length) {
        context.addIssue({
          code: "custom",
          message:
            "Duplicate pinned OpenCode sessionID across IRC registrations",
        });
      }

      const teamPins = teams.flatMap((team) =>
        team.backend.type === "opencode" && team.backend.sessionID
          ? [team.backend.sessionID]
          : [],
      );

      const slackPins = new Set(
        bots.flatMap((bot) =>
          bot.backend.type === "opencode" && bot.backend.sessionID
            ? [bot.backend.sessionID]
            : [],
        ),
      );

      if (
        new Set(teamPins).size !== teamPins.length ||
        teamPins.some((pin) => slackPins.has(pin))
      ) {
        context.addIssue({
          code: "custom",
          message: "A pinned session needs one primary chat transport owner",
        });
      }

      if (new Set(teams.map((team) => team.socketPath)).size !== teams.length) {
        context.addIssue({
          code: "custom",
          message: "Teams registrations need separate socket paths",
        });
      }

      // An audit channel is never a conversation in any registration: another
      // Ship listing it would answer mirrored lines. Host names and ports do
      // Not prove two servers distinct (aliases, addresses, proxies), so every
      // IRC registration counts, under the widest name folding.
      const shipChannels = new Set(
        irc.flatMap((registration) => registration.channels.map(widestFold)),
      );

      for (const registration of irc) {
        const audit = registration.audit?.channel;

        if (audit !== undefined && shipChannels.has(widestFold(audit))) {
          context.addIssue({
            code: "custom",
            message: `IRC audit channel of ${registration.id} is a ship channel of an IRC registration`,
          });
        }
      }

      const ircSecrets = irc.flatMap((registration) => [
        ...(registration.passwordEnv ? [registration.passwordEnv] : []),
        ...registration.crew.flatMap((member) =>
          member.passwordEnv ? [member.passwordEnv] : [],
        ),
      ]);

      if (new Set(ircSecrets).size !== ircSecrets.length) {
        context.addIssue({
          code: "custom",
          message: "Each IRC account needs its own passwordEnv",
        });
      }

      for (const [feature, report] of [
        ["maintenance", maintenance?.report],
        ["quotaWatch", quotaWatch?.report],
      ] as const) {
        if (!report) {
          continue;
        }

        const bot = bots.find((item) => item.id === report.bot);

        const matches = (rules: readonly string[]) =>
          rules.includes("*") || rules.includes(report.channel);

        if (
          !bot ||
          matches(bot.access.deniedChannels) ||
          (feature === "maintenance" && !matches(bot.access.channels))
        ) {
          context.addIssue({
            code: "custom",
            path: [feature, "report"],
            message:
              feature === "maintenance"
                ? "Maintenance report bot must exist and allow the report channel"
                : "Quota report bot must exist and not deny the report channel",
          });
        }
      }

      for (const [index, bot] of bots.entries()) {
        if (bot.captainPost && bot.backend.type !== "opencode") {
          context.addIssue({
            code: "custom",
            path: ["bots", index, "captainPost"],
            message: "captainPost requires an OpenCode captain backend",
          });
        }
      }

      const cronDirectories = bots.flatMap((bot) =>
        bot.cronjobs ? [resolve(bot.cronjobs.directory)] : [],
      );

      if (new Set(cronDirectories).size !== cronDirectories.length) {
        context.addIssue({
          code: "custom",
          message: "Each bot needs a separate cronjobs directory",
        });
      }

      const pinnedSessions = bots.flatMap((bot) =>
        bot.backend.type === "opencode" && bot.backend.sessionID !== undefined
          ? [bot.backend.sessionID]
          : [],
      );

      if (new Set(pinnedSessions).size !== pinnedSessions.length) {
        context.addIssue({
          code: "custom",
          message:
            "Duplicate pinned OpenCode sessionID; each root needs one bot owner",
        });
      }

      for (const field of [
        "id",
        "appId",
        "botTokenEnv",
        "appTokenEnv",
      ] as const) {
        const values = bots.map((bot) =>
          field === "id" ? bot.id : bot.slack[field],
        );

        if (new Set(values).size !== values.length) {
          context.addIssue({
            code: "custom",
            message: `Duplicate bot ${field}`,
          });
        }
      }
    },
  );

const usageGuardConfigCheck = settingsCheck<typeof configFields.Type>(
  ({ usageGuard, irc, quotaWatch }, context) => {
    if (
      usageGuard?.enabled &&
      !irc.some(
        (registration) =>
          registration.id === usageGuard.sender &&
          registration.fleetPolicy?.role === "rear_admiral",
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["usageGuard", "sender"],
        message:
          "Usage guard sender must name a rear admiral's IRC registration",
      });
    }

    if (usageGuard?.enabled && usageGuard.stateFile === quotaWatch?.stateFile) {
      context.addIssue({
        code: "custom",
        path: ["usageGuard", "stateFile"],
        message: "Usage guard and quotaWatch must use separate state files",
      });
    }
  },
);

export const configSchemaForPath = (
  path?: string,
  notificationReload = false,
) =>
  configFields.check(
    checkDispatchConfiguration,
    configCheck(notificationReload),
    historyConfigCheck(path ? dirname(resolve(path)) : undefined),
    usageGuardConfigCheck,
  );

export const configSchema = configSchemaForPath();

/** Live access changes may revoke pending display work, never redirect it.
 * The reload planner still requires identical notification topology. */
export const reloadConfigSchema = configSchemaForPath(undefined, true);

export type BotConfig = typeof botSchema.Type;

/** Loaded configuration; `dataDirectory` is absolute. */
export type Config = typeof configSchema.Type;

export async function loadConfig(path: string) {
  const config = decodeSettings(
    configSchemaForPath(path),
    await Bun.file(path).json(),
  );

  const dataDirectory = resolve(dirname(resolve(path)), config.dataDirectory);

  // Rejection, not a compatibility reader: never create a parallel empty store.
  if (
    existsSync(join(dataDirectory, "pogo.sqlite")) ||
    (basename(dataDirectory) === ".stargate" &&
      !existsSync(join(dataDirectory, "stargate.sqlite")) &&
      existsSync(join(dirname(dataDirectory), ".pogo")))
  ) {
    throw new Error(
      "Unconverted Pogo state detected. Stop and complete docs/hard-cutover.md before starting Stargate; do not delete state.",
    );
  }

  return {
    ...config,
    dataDirectory,
  };
}
