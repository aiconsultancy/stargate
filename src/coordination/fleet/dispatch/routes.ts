import { Schema } from "effect";

/**
 * Every Subspace API route and query spelling that agent dispatch uses, in
 * one place. Both API implementations serve the same JSON under `/api/v1`.
 */
const prefix = "/api/v1";
const segment = (value: string) => encodeURIComponent(value);

export const pageLimit = 100;

export const openAssignmentStates = [
  "triage",
  "backlog",
  "unstarted",
  "started",
];

export const closedAssignmentStates = ["completed", "canceled", "duplicate"];

export type AssignmentIssueFilter = "open" | "closed";

const assignmentStates = {
  open: openAssignmentStates,
  closed: closedAssignmentStates,
};

export const dispatchRoutes = {
  /** The authenticated officer. */
  me: () => `${prefix}/me`,
  reconcileChannelStatus: (fleetId: string) =>
    `${prefix}/fleets/${segment(fleetId)}/channel-status/reconcile`,
  /** A fleet by slug or UUID, with its agents' rank and availability. */
  fleet: (reference: string) => `${prefix}/fleets/${segment(reference)}`,
  initiatives: (cursor?: string) => `${prefix}/initiatives?${page(cursor)}`,
  projects: (cursor?: string) => `${prefix}/projects?${page(cursor)}`,
  recentIssues: (
    filter: "assignee" | "projectIds",
    ids: readonly string[],
    timeFilter: "activitySince" | "updatedSince",
    since: string,
  ) => {
    const query = new URLSearchParams({
      [timeFilter]: since,
      limit: "1",
      includeArchived: "true",
    });

    for (const id of ids) {
      query.append(filter, id);
    }

    return `${prefix}/issues?${query}`;
  },
  commentReplies: (from: string, to: string, cursor?: string) => {
    const query = new URLSearchParams(page(cursor, 20));

    query.set("entityType", "IssueComment");
    query.set("action", "issueCommentAdded");
    query.set("from", from);
    query.set("to", to);

    return `${prefix}/audit?${query}`;
  },
  decisions: (cursor?: string) => `${prefix}/decisions?${page(cursor)}`,
  proposedDecisions: (issue: string, cursor?: string) => {
    const query = new URLSearchParams(page(cursor));
    query.set("issue", issue);
    query.set("status", "proposed");

    return `${prefix}/decisions?${query}`;
  },
  /** Behaviour 1: issues assigned to these agents, changed since a time. */
  assignedIssues: (
    assignees: readonly string[],
    updatedSince: string | undefined,
    cursor?: string,
    filter?: AssignmentIssueFilter,
  ) => {
    const query = new URLSearchParams();

    for (const id of assignees) {
      query.append("assignee", id);
    }

    for (const state of filter ? assignmentStates[filter] : []) {
      query.append("stateType", state);
    }

    if (updatedSince !== undefined) {
      query.set("updatedSince", updatedSince);
    }

    return `${prefix}/issues?${query.toString()}&${page(cursor)}`;
  },
  /** Behaviour 2: unassigned issues flagged Ready for agents. */
  readyIssues: (cursor?: string) => {
    const query = new URLSearchParams({
      readyForAgents: "true",
      assignee: "none",
    });

    return `${prefix}/issues?${query.toString()}&${page(cursor)}`;
  },
  initiativeDailyUpdateActivity: (
    fleetId: string,
    from: string,
    through: string,
    after?: string,
  ) =>
    `${prefix}/fleets/${segment(fleetId)}/initiative-daily-update-activity?${new URLSearchParams(
      {
        from,
        through,
        ...(after && { after }),
      },
    )}`,
  initiativeDailyUpdate: (initiativeId: string, reportDate: string) =>
    `${prefix}/initiatives/${segment(initiativeId)}/daily-updates/${segment(reportDate)}`,
  decisionOutcomes: (fleetId: string, cursor?: string) =>
    `${prefix}/fleets/${segment(fleetId)}/decision-outcomes?${page(cursor, 10)}`,
  decisionOutcomeDelivered: (
    fleetId: string,
    eventId: string,
    version?: number,
  ) => {
    const path = `${prefix}/fleets/${segment(fleetId)}/decision-outcomes/${segment(eventId)}/delivered`;

    return version === undefined ? path : `${path}?version=${version}`;
  },
  createIdempotentIssue: () => `${prefix}/issues/idempotent`,
  /** One issue by UUID or identifier; PATCH it with `version` to edit. */
  issue: (reference: string) => `${prefix}/issues/${segment(reference)}`,
  fleetOffer: (reference: string) =>
    `${prefix}/issues/${segment(reference)}/fleet-offer`,
  acceptFleetOffer: (reference: string) =>
    `${prefix}/issues/${segment(reference)}/fleet-offer/accept`,
  comments: (reference: string) =>
    `${prefix}/issues/${segment(reference)}/comments`,
  commentListing: (reference: string, cursor?: string) =>
    `${prefix}/issues/${segment(reference)}/comments?${page(cursor)}`,
} as const;

/** Body fields of the versioned issue edit. */
export const issueEdit = {
  assign: (version: number, assigneeId: string) => ({
    version,
    assigneeId,
    primaryFleetDispatch: true,
  }),
  acceptFleetOffer: (version: number, assigneeId: string, offerId: string) => ({
    version,
    assigneeId,
    offerId,
  }),
  clearReady: (version: number) => ({
    version,
    readyForAgents: false,
    primaryFleetDispatch: true,
  }),
} as const;

export const commentBody = (body: string) => ({ body });

function page(cursor: string | undefined, limit = pageLimit) {
  const query = new URLSearchParams({ limit: String(limit) });

  if (cursor !== undefined) {
    query.set("cursor", cursor);
  }

  return query.toString();
}

export type FleetOfferRequest = {
  offerId: string;
  timeoutSeconds: number;
  release?: true;
};

export const issueActivitySchema = Schema.Struct({
  lastActivityAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  updatedAt: Schema.DateTimeUtcFromString,
});

export const decisionActivitySchema = Schema.Struct({
  projectId: Schema.String,
  recordedByUserId: Schema.String,
  updatedAt: Schema.DateTimeUtcFromString,
});

export const initiativeActivitySchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      initiativeId: Schema.String.check(Schema.isUUID()),
      name: Schema.String,
      evidence: Schema.Array(
        Schema.Struct({
          kind: Schema.Literals(["issue", "decision", "pullRequest"]),
          reference: Schema.String,
          title: Schema.String,
          state: Schema.String,
          occurredAt: Schema.String,
        }),
      ),
    }),
  ),
  nextAfter: Schema.NullOr(Schema.String.check(Schema.isUUID())),
});

export const channelStatusSchema = Schema.Struct({
  changed: Schema.Boolean,
  revision: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  nextDueAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});

export const fleetOfferSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("legacy") }),
  Schema.Struct({ kind: Schema.Literal("waiting") }),
  Schema.Struct({ kind: Schema.Literal("held"), remainingMs: Schema.Int }),
]);

export type FleetOfferResult = typeof fleetOfferSchema.Type;
