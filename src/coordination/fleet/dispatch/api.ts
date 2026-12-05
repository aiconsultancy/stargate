import { Result, Schema } from "effect";
import { checkServiceSocket } from "../../../lib/unix-socket";
import { commentIdPattern } from "./protocol";
import { commentBody, dispatchRoutes, issueEdit } from "./routes";

/** A PATCH body built by `issueEdit`. */
type IssueEdit = ReturnType<(typeof issueEdit)[keyof typeof issueEdit]>;

export type AgentRank = "rearAdmiral" | "captain" | "crew";

export type FleetAgent = {
  userId: string;
  name: string;
  rank: string;
  available: boolean;
  ircNick?: string;
  shipChannel?: string;
};

export type FleetRoster = {
  id: string;
  slug: string;
  agents: FleetAgent[];
  ships?: readonly { name: string; channel: string | null }[];
};

export type DispatchIssue = {
  id: string;
  identifier: string;
  title: string;
  projectId: string;
  version: number;
  updatedAt: string;
  assignee: {
    userId: string;
    kind: string;
    rank: string | undefined;
    fleetId: string | undefined;
  } | null;
  /** Undefined when the API predates the field. */
  readyForAgents: boolean | undefined;
  stateType: string;
  archived: boolean;
  type?: string;
};

export type DispatchIdentity = {
  userId: string;
  kind: string;
  agentRank: string | null;
  fleetId: string | null;
  features?: readonly string[];
};

export type FleetOfferRequest = {
  offerId: string;
  timeoutSeconds: number;
  release?: true;
};

const fleetOfferSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("legacy") }),
  Schema.Struct({ kind: Schema.Literal("waiting") }),
  Schema.Struct({ kind: Schema.Literal("held"), remainingMs: Schema.Int }),
]);

type FleetOfferResult = typeof fleetOfferSchema.Type;

export type CommentReply = { comment: string; issue: string; at: number };

/**
 * One poll's stretch of an issue listing: at most a page budget, so no
 * listing is too long to make progress. `next` continues it at a later poll
 * (the API's cursor, bound to the same filter); undefined at the end.
 */
export type ListingPart<T> = { items: T[]; next: string | undefined };

/** A versioned edit either applied (with the new version when returned) or lost a race. */
export type EditResult =
  | { conflict: false; version: number | undefined }
  | { conflict: true };

const decisionOutcomeSchema = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  identifier: Schema.String.check(
    Schema.isPattern(/^D-[0-9]{5,19}-[A-Z][A-Z0-9]{1,4}$/u),
  ),
  recordedByUserId: Schema.String.check(Schema.isUUID()),
  status: Schema.Literals(["accepted", "rejected"]),
  hasAnswerNotes: Schema.optional(Schema.Boolean),
  proposalRecordedByUserId: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isUUID())),
  ),
  designDocument: Schema.optional(
    Schema.NullOr(
      Schema.String.check(
        Schema.isPattern(/^[A-Z][A-Z0-9]{1,9}-DOC-[1-9][0-9]{0,9}$/u),
      ),
    ),
  ),
  designRevision: Schema.optional(
    Schema.NullOr(
      Schema.Int.check(
        Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }),
      ),
    ),
  ),
});

export type DecisionOutcome = typeof decisionOutcomeSchema.Type;

const initiativeActivitySchema = Schema.Struct({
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

export type InitiativeUpdateActivity =
  (typeof initiativeActivitySchema.Type.items)[number];

/** The API surface the dispatcher needs; tests supply a fake. */
export interface DispatchApi {
  me(signal: AbortSignal): Promise<DispatchIdentity>;
  fleet(reference: string, signal: AbortSignal): Promise<FleetRoster>;
  /** Projects whose effective fleet assignments include this fleet. */
  fleetProjects(
    fleetId: string,
    signal: AbortSignal,
    scope?: "primary",
  ): Promise<Set<string>>;
  /** Issues assigned to these agents, from `cursor` (the start when undefined). */
  assignedIssues(
    assignees: readonly string[],
    updatedSince: string | undefined,
    cursor: string | undefined,
    signal: AbortSignal,
    filter?: { waitingOnly?: boolean },
  ): Promise<ListingPart<DispatchIssue>>;
  readyIssues(
    cursor: string | undefined,
    signal: AbortSignal,
  ): Promise<ListingPart<DispatchIssue>>;
  decisionOutcomes?(
    fleetId: string,
    cursor: string | undefined,
    signal: AbortSignal,
  ): Promise<ListingPart<DecisionOutcome>>;
  acknowledgeDecisionOutcome?(
    fleetId: string,
    outcomeId: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Undefined when the issue is gone or no longer readable. */
  issue(
    reference: string,
    signal: AbortSignal,
  ): Promise<DispatchIssue | undefined>;
  fleetOffer(
    reference: string,
    request: FleetOfferRequest,
    signal: AbortSignal,
  ): Promise<FleetOfferResult>;
  assign(
    reference: string,
    version: number,
    assigneeId: string,
    signal: AbortSignal,
    fleetOfferId?: string,
  ): Promise<EditResult>;
  clearReady(
    reference: string,
    version: number,
    signal: AbortSignal,
  ): Promise<EditResult>;
  comment(reference: string, body: string, signal: AbortSignal): Promise<void>;
}

/** Status only: response bodies, headers and credentials are never kept. */
export class DispatchApiError extends Error {
  public constructor(
    public readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = "DispatchApiError";
  }
}

export class DecisionRelayError extends DispatchApiError {
  public constructor(
    message:
      | "The decision relay socket is missing or unsafe"
      | "The decision relay identity does not match the confirmed rear admiral",
  ) {
    super(undefined, message);
  }
}

const nullableString = Schema.optional(Schema.NullOr(Schema.String));

const commentAuditSchema = Schema.Struct({
  occurredAt: Schema.String,
  action: Schema.String,
  actorType: Schema.String,
  entityType: Schema.String,
  entityId: nullableString,
  changes: Schema.Struct({
    issueId: nullableString,
    parentCommentId: nullableString,
    imported: Schema.optional(Schema.Boolean),
  }),
});

const issueSchema = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  type: Schema.optional(Schema.String),
  projectId: Schema.String,
  version: Schema.Finite,
  updatedAt: Schema.String,
  assignee: Schema.NullOr(
    Schema.Struct({
      userId: Schema.String,
      kind: Schema.String,
      agent: Schema.optional(
        Schema.NullOr(
          Schema.Struct({ rank: Schema.String, fleetId: nullableString }),
        ),
      ),
    }),
  ),
  readyForAgents: Schema.optional(Schema.Boolean),
  state: Schema.Struct({ type: Schema.String }),
  archivedAt: nullableString,
});

const pageSchema = Schema.Struct({
  items: Schema.Array(Schema.Unknown),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
});

const fleetSchema = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  agents: Schema.Array(
    Schema.Struct({
      userId: Schema.String,
      name: Schema.String,
      rank: Schema.String,
      available: Schema.optional(Schema.Boolean),
      ircNick: nullableString,
      shipChannel: nullableString,
    }),
  ),
  ships: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        channel: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});

const issueActivitySchema = Schema.Struct({
  lastActivityAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
  updatedAt: Schema.DateTimeUtcFromString,
});

const decisionActivitySchema = Schema.Struct({
  projectId: Schema.String,
  recordedByUserId: Schema.String,
  updatedAt: Schema.DateTimeUtcFromString,
});

const meSchema = Schema.Struct({
  userId: Schema.String,
  kind: Schema.String,
  agentRank: Schema.optional(Schema.NullOr(Schema.String)),
  fleetId: nullableString,
  features: Schema.optional(Schema.Array(Schema.String)),
});

const initiativeSchema = Schema.Struct({
  id: Schema.String,
  parentId: nullableString,
  fleetId: nullableString,
  effectiveFleetIds: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.String)),
  ),
});

const projectSchema = Schema.Struct({
  id: Schema.String,
  initiativeId: nullableString,
});

function decode<S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  value: unknown,
  what: string,
): S["Type"] {
  const result = Schema.decodeUnknownResult(schema)(value);

  if (Result.isFailure(result)) {
    throw new DispatchApiError(undefined, `Unexpected ${what} from the API`);
  }

  return result.success;
}

export function toDispatchIssue(value: unknown): DispatchIssue {
  const issue = decode(issueSchema, value, "issue");

  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    projectId: issue.projectId,
    version: issue.version,
    updatedAt: issue.updatedAt,
    assignee: issue.assignee
      ? {
          userId: issue.assignee.userId,
          kind: issue.assignee.kind,
          rank: issue.assignee.agent?.rank,
          fleetId: issue.assignee.agent?.fleetId ?? undefined,
        }
      : null,
    readyForAgents: issue.readyForAgents,
    stateType: issue.state.type,
    ...(issue.type && { type: issue.type }),
    archived: issue.archivedAt !== undefined && issue.archivedAt !== null,
  };
}

function json(status: number, text: string): unknown {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new DispatchApiError(status, "API response is not JSON");
  }
}

/**
 * Pages of an issue listing read in one call; a longer listing continues at
 * the next poll from the returned cursor, so its size never blocks a poll.
 */
const issuePageBudget = 50;

/**
 * Initiatives and projects are needed whole for fleet membership. Bound the
 * walk anyway, so a misbehaving cursor never loops forever; a longer listing
 * leaves membership unknown, which defers offers rather than permitting them.
 */
const maxReferencePages = 500;
const maxBodyBytes = 8 * 1024 * 1024;

export type SubspaceApiOptions = (
  | {
      /** API origin, optionally ending in /api. */
      baseUrl: string;
      tokenEnv: string;
      headersEnv: Readonly<Record<string, string>>;
    }
  | {
      /** Local proxy that signs each request as the enrolled rear admiral. */
      socketPath: string;
      /** Use a separate service socket for decision outcomes. */
      decisionRelay?: true | undefined;
    }
) & {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

/** HTTPS client for the Subspace API. Never logs requests or responses. */
export class SubspaceApi implements DispatchApi {
  private readonly base: string;
  private readonly socketPath: string | undefined;
  private readonly authorize: (headers: Headers) => void;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  public constructor(options: SubspaceApiOptions) {
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;

    if ("socketPath" in options) {
      this.base = "http://localhost";
      this.socketPath = options.socketPath;
      const { socketPath, decisionRelay } = options;

      this.authorize = !decisionRelay
        ? () => {}
        : () => {
            try {
              checkServiceSocket(socketPath);
            } catch {
              throw new DecisionRelayError(
                "The decision relay socket is missing or unsafe",
              );
            }
          };
    } else {
      this.base = options.baseUrl.replace(/\/+$/, "").replace(/\/api$/, "");
      this.authorize = (headers) => {
        this.addCredentials(headers, options);
      };
    }
  }

  public get usesEnrolledIdentity() {
    return this.socketPath !== undefined;
  }

  private headers(body: boolean) {
    const headers = new Headers({ accept: "application/json" });

    if (body) {
      headers.set("content-type", "application/json");
    }

    this.authorize(headers);

    return headers;
  }

  private addCredentials(
    headers: Headers,
    options: Extract<SubspaceApiOptions, { tokenEnv: string }>,
  ) {
    const env = options.env ?? process.env;
    const token = env[options.tokenEnv]?.trim();

    if (!token) {
      throw new DispatchApiError(
        undefined,
        "The agent dispatch API token is not set",
      );
    }

    headers.set("authorization", `Bearer ${token}`);

    for (const [name, variable] of Object.entries(options.headersEnv)) {
      const value = env[variable]?.trim();

      if (!value) {
        throw new DispatchApiError(
          undefined,
          "An agent dispatch API header variable is not set",
        );
      }

      headers.set(name, value);
    }
  }

  /**
   * One request. A 404 or 409 is returned for the caller to interpret; any
   * other failure is a DispatchApiError carrying the status only.
   */
  private async request(
    method: "GET" | "PATCH" | "POST" | "PUT",
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<{ status: number; text: string }> {
    let response: Response;

    try {
      response = await this.fetcher(`${this.base}${path}`, {
        method,
        ...(this.socketPath !== undefined && { unix: this.socketPath }),
        headers: this.headers(body !== undefined),
        ...(body !== undefined && { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
      });
    } catch (error) {
      if (error instanceof DispatchApiError) {
        throw error;
      }

      signal.throwIfAborted();
      throw new DispatchApiError(undefined, "The Subspace API is unreachable");
    }

    let text: string;

    try {
      text = await response.text();
    } catch {
      signal.throwIfAborted();

      // A successful write status is the outcome; its body is optional.
      if (method !== "GET" && response.ok) {
        return { status: response.status, text: "" };
      }

      throw new DispatchApiError(
        response.status,
        "The Subspace API response was cut short",
      );
    }

    if (text.length > maxBodyBytes) {
      throw new DispatchApiError(response.status, "API response too large");
    }

    if (response.status === 409 || response.status === 404) {
      return { status: response.status, text: "" };
    }

    if (!response.ok) {
      throw new DispatchApiError(
        response.status,
        `The Subspace API answered HTTP ${response.status}`,
      );
    }

    return { status: response.status, text };
  }

  private async get(path: string, signal: AbortSignal) {
    const { status, text } = await this.request("GET", path, signal);

    if (status === 404 || status === 409) {
      throw new DispatchApiError(status, `The Subspace API answered ${status}`);
    }

    return json(status, text);
  }

  public async initiativeDailyUpdateActivity(
    fleetId: string,
    from: Date,
    through: Date,
    signal: AbortSignal,
  ): Promise<InitiativeUpdateActivity[]> {
    const items: InitiativeUpdateActivity[] = [];
    let after: string | undefined;

    for (let page = 0; page < maxReferencePages; page++) {
      const result = decode(
        initiativeActivitySchema,
        await this.get(
          dispatchRoutes.initiativeDailyUpdateActivity(
            fleetId,
            from.toISOString(),
            through.toISOString(),
            after,
          ),
          signal,
        ),
        "initiative activity",
      );

      items.push(...result.items);

      if (!result.nextAfter) {
        return items;
      }

      if (after && result.nextAfter <= after) {
        break;
      }

      after = result.nextAfter;
    }

    throw new DispatchApiError(
      undefined,
      "Initiative activity listing did not finish",
    );
  }

  public async publishInitiativeDailyUpdate(
    initiativeId: string,
    reportDate: string,
    window: { from: string; through: string; timeZone: string },
    signal: AbortSignal,
  ): Promise<void> {
    const { status } = await this.request(
      "PUT",
      dispatchRoutes.initiativeDailyUpdate(initiativeId, reportDate),
      signal,
      window,
    );

    if (status === 404 || status === 409) {
      throw new DispatchApiError(
        status,
        "The initiative update could not be published",
      );
    }
  }

  /** Up to `budget` pages from `from`; `next` is where the listing goes on. */
  private async walk(
    route: (cursor?: string) => string,
    from: string | undefined,
    budget: number,
    signal: AbortSignal,
  ): Promise<ListingPart<unknown>> {
    const items: unknown[] = [];
    let cursor = from;

    for (let page = 0; page < budget; page++) {
      const result = decode(
        pageSchema,
        await this.get(route(cursor), signal),
        "page",
      );

      items.push(...result.items);

      if (!result.nextCursor) {
        return { items, next: undefined };
      }

      if (result.nextCursor === cursor) {
        throw new DispatchApiError(undefined, "API listing cursor repeated");
      }

      cursor = result.nextCursor;
    }

    return { items, next: cursor };
  }

  /** A whole listing, or an error when it exceeds the reference bound. */
  private async pages(
    route: (cursor?: string) => string,
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const { items, next } = await this.walk(
      route,
      undefined,
      maxReferencePages,
      signal,
    );

    if (next !== undefined) {
      throw new DispatchApiError(
        undefined,
        "API listing exceeded its page bound",
      );
    }

    return items;
  }

  private async issueListing(
    route: (cursor?: string) => string,
    from: string | undefined,
    signal: AbortSignal,
  ): Promise<ListingPart<DispatchIssue>> {
    const part = await this.walk(route, from, issuePageBudget, signal);

    return { items: part.items.map(toDispatchIssue), next: part.next };
  }

  public async me(signal: AbortSignal): Promise<DispatchIdentity> {
    const me = decode(
      meSchema,
      await this.get(dispatchRoutes.me(), signal),
      "identity",
    );

    return {
      userId: me.userId,
      kind: me.kind,
      agentRank: me.agentRank ?? null,
      fleetId: me.fleetId ?? null,
      ...(me.features && { features: me.features }),
    };
  }

  public async fleet(
    reference: string,
    signal: AbortSignal,
  ): Promise<FleetRoster> {
    const fleet = decode(
      fleetSchema,
      await this.get(dispatchRoutes.fleet(reference), signal),
      "fleet",
    );

    return {
      id: fleet.id,
      slug: fleet.slug,
      ...(fleet.ships && { ships: fleet.ships }),
      agents: fleet.agents.map((agent) => ({
        userId: agent.userId,
        name: agent.name,
        rank: agent.rank,
        available: agent.available ?? true,
        ...(agent.ircNick && { ircNick: agent.ircNick }),
        ...(agent.shipChannel && { shipChannel: agent.shipChannel }),
      })),
    };
  }

  public async fleetProjects(
    fleetId: string,
    signal: AbortSignal,
    scope?: "primary",
  ) {
    const initiatives = new Map(
      (await this.pages(dispatchRoutes.initiatives, signal)).map((item) => {
        const value = decode(initiativeSchema, item, "initiative");

        return [value.id, value] as const;
      }),
    );

    const belongsToFleet = (id: string | null | undefined) => {
      const seen = new Set<string>();
      let current = id ? initiatives.get(id) : undefined;

      while (current && !seen.has(current.id)) {
        if (
          current.effectiveFleetIds !== null &&
          current.effectiveFleetIds !== undefined
        ) {
          return scope === "primary"
            ? current.effectiveFleetIds[0] === fleetId
            : current.effectiveFleetIds.includes(fleetId);
        }

        if (current.fleetId) {
          return current.fleetId === fleetId;
        }

        seen.add(current.id);
        current = current.parentId
          ? initiatives.get(current.parentId)
          : undefined;
      }

      return false;
    };

    const projects = new Set<string>();

    for (const item of await this.pages(dispatchRoutes.projects, signal)) {
      const project = decode(projectSchema, item, "project");

      if (belongsToFleet(project.initiativeId)) {
        projects.add(project.id);
      }
    }

    return projects;
  }

  public async recentIssueActivity(
    projects: ReadonlySet<string>,
    officers: ReadonlySet<string>,
    since: string,
    signal: AbortSignal,
  ): Promise<boolean | null> {
    const sinceMs = Date.parse(since);
    const checks: Promise<boolean>[] = [];

    for (const [field, ids] of [
      ["assignee", officers],
      ["projectIds", projects],
    ] as const) {
      const values = [...ids];

      for (let offset = 0; offset < values.length; offset += 50) {
        for (const time of ["activitySince", "updatedSince"] as const) {
          const route = dispatchRoutes.recentIssues(
            field,
            values.slice(offset, offset + 50),
            time,
            since,
          );

          checks.push(
            this.get(route, signal).then((value) => {
              const page = decode(pageSchema, value, "issue activity page");

              const [item] = page.items;

              if (item === undefined && !page.nextCursor) {
                return false;
              }

              const issue = decode(issueActivitySchema, item, "recent issue");

              const changed =
                time === "activitySince"
                  ? issue.lastActivityAt
                  : issue.updatedAt;

              if (!changed || changed.epochMilliseconds < sinceMs) {
                throw new DispatchApiError(
                  undefined,
                  "Issue activity filter returned an older result",
                );
              }

              return true;
            }),
          );
        }
      }
    }

    const results = await Promise.allSettled(checks);

    if (
      results.some((result) => result.status === "fulfilled" && result.value)
    ) {
      return true;
    }

    return results.some((result) => result.status === "rejected")
      ? null
      : false;
  }

  public async recentDecisionActivity(
    projects: ReadonlySet<string>,
    officers: ReadonlySet<string>,
    since: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    let cursor: string | undefined;
    const sinceMs = Date.parse(since);
    const cursors = new Set<string>();

    // The API orders by creation, so even an old decision can have a recent
    // Outcome. Exhaust the listing before declaring the window empty.
    for (;;) {
      signal.throwIfAborted();
      const part = await this.walk(dispatchRoutes.decisions, cursor, 1, signal);

      for (const item of part.items) {
        const decision = decode(decisionActivitySchema, item, "decision");

        if (
          decision.updatedAt.epochMilliseconds >= sinceMs &&
          (projects.has(decision.projectId) ||
            officers.has(decision.recordedByUserId))
        ) {
          return true;
        }
      }

      if (!part.next) {
        return false;
      }

      if (cursors.has(part.next)) {
        throw new DispatchApiError(
          undefined,
          "Decision listing cursor repeated",
        );
      }

      cursors.add(part.next);
      cursor = part.next;
    }
  }

  public async assignedIssues(
    assignees: readonly string[],
    updatedSince: string | undefined,
    cursor: string | undefined,
    signal: AbortSignal,
    filter?: { waitingOnly?: boolean },
  ) {
    if (assignees.length === 0) {
      return { items: [], next: undefined };
    }

    return this.issueListing(
      (page) =>
        dispatchRoutes.assignedIssues(
          assignees,
          updatedSince,
          page,
          filter?.waitingOnly,
        ),
      cursor,
      signal,
    );
  }

  public readyIssues(cursor: string | undefined, signal: AbortSignal) {
    return this.issueListing(dispatchRoutes.readyIssues, cursor, signal);
  }

  public async decisionOutcomes(
    fleetId: string,
    cursor: string | undefined,
    signal: AbortSignal,
  ): Promise<ListingPart<DecisionOutcome>> {
    const page = await this.walk(
      (next) => dispatchRoutes.decisionOutcomes(fleetId, next),
      cursor,
      1,
      signal,
    );

    return {
      items: page.items.map((item) =>
        decode(decisionOutcomeSchema, item, "decision outcome"),
      ),
      next: page.next,
    };
  }

  public async acknowledgeDecisionOutcome(
    fleetId: string,
    outcomeId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { status } = await this.request(
      "POST",
      dispatchRoutes.decisionOutcomeDelivered(fleetId, outcomeId),
      signal,
    );

    if (status !== 204) {
      throw new DispatchApiError(
        status,
        "The API refused the decision delivery receipt",
      );
    }
  }

  public async commentReplies(
    from: number,
    to: number,
    cursor: string | undefined,
    signal: AbortSignal,
  ): Promise<ListingPart<CommentReply>> {
    const route = (next?: string) =>
      dispatchRoutes.commentReplies(
        new Date(from).toISOString(),
        new Date(to).toISOString(),
        next,
      );

    const part = await this.walk(route, cursor, 1, signal);
    const items: CommentReply[] = [];

    for (const value of part.items) {
      const row = decode(commentAuditSchema, value, "comment audit");
      const changes = row.changes;
      const at = Date.parse(row.occurredAt);

      if (
        row.action === "issueCommentAdded" &&
        row.actorType === "human" &&
        row.entityType === "IssueComment" &&
        row.entityId &&
        commentIdPattern.test(row.entityId) &&
        changes.issueId &&
        commentIdPattern.test(changes.issueId) &&
        changes.parentCommentId &&
        commentIdPattern.test(changes.parentCommentId) &&
        changes.imported === false &&
        Number.isFinite(at)
      ) {
        items.push({ comment: row.entityId, issue: changes.issueId, at });
      }
    }

    return { items, next: part.next };
  }

  public async issue(reference: string, signal: AbortSignal) {
    const { status, text } = await this.request(
      "GET",
      dispatchRoutes.issue(reference),
      signal,
    );

    if (status === 404) {
      return;
    }

    if (status === 409) {
      throw new DispatchApiError(status, `The Subspace API answered ${status}`);
    }

    return toDispatchIssue(json(status, text));
  }

  public async createIdempotentIssue(
    {
      readyForAgents,
      ...body
    }: {
      projectId: string;
      parentId: string;
      idempotencyKey: string;
      title: string;
      summary: string;
      description: string;
      readyForAgents: boolean;
    },
    signal: AbortSignal,
  ) {
    const { status } = await this.request(
      "POST",
      dispatchRoutes.createIdempotentIssue(),
      signal,
      { ...body, readyForAgents: readyForAgents || undefined },
    );

    if (status !== 201) {
      throw new DispatchApiError(
        status,
        "Subspace did not accept idempotent issue creation",
      );
    }
  }

  private async edit(
    path: string,
    body: IssueEdit,
    signal: AbortSignal,
    method: "PATCH" | "POST" = "PATCH",
  ): Promise<EditResult> {
    const { status, text } = await this.request(method, path, signal, body);

    if (status === 404) {
      throw new DispatchApiError(404, "The issue is no longer available");
    }

    if (status === 409) {
      return { conflict: true };
    }

    // A 2xx means the write was applied; an unreadable body only hides the
    // New version, which the next read supplies.
    const version = Schema.decodeUnknownResult(
      Schema.fromJsonString(Schema.Struct({ version: Schema.Finite })),
    )(text);

    return {
      conflict: false,
      version: Result.isSuccess(version) ? version.success.version : undefined,
    };
  }

  public async fleetOffer(
    reference: string,
    request: FleetOfferRequest,
    signal: AbortSignal,
  ): Promise<FleetOfferResult> {
    const { status, text } = await this.request(
      "POST",
      dispatchRoutes.fleetOffer(reference),
      signal,
      request,
    );

    if (status === 409) {
      return { kind: "waiting" };
    }

    if (status === 404) {
      throw new DispatchApiError(
        status,
        "The fleet offer route or issue is not available",
      );
    }

    return decode(
      Schema.fromJsonString(fleetOfferSchema),
      text,
      "fleet offer turn",
    );
  }

  public assign(
    reference: string,
    version: number,
    assigneeId: string,
    signal: AbortSignal,
    fleetOfferId?: string,
  ) {
    if (fleetOfferId) {
      return this.edit(
        dispatchRoutes.acceptFleetOffer(reference),
        issueEdit.acceptFleetOffer(version, assigneeId, fleetOfferId),
        signal,
        "POST",
      );
    }

    return this.edit(
      dispatchRoutes.issue(reference),
      issueEdit.assign(version, assigneeId),
      signal,
    );
  }

  public clearReady(reference: string, version: number, signal: AbortSignal) {
    return this.edit(
      dispatchRoutes.issue(reference),
      issueEdit.clearReady(version),
      signal,
    );
  }

  public async hasComment(
    reference: string,
    receipt: string,
    signal: AbortSignal,
  ) {
    const comments = await this.pages(
      (cursor) => dispatchRoutes.commentListing(reference, cursor),
      signal,
    );

    const commentSchema = Schema.Struct({ body: Schema.String });

    return comments.some((value) =>
      decode(commentSchema, value, "issue comment").body.endsWith(receipt),
    );
  }

  /** A 2xx is a recorded comment; its body is not needed. */
  public async comment(reference: string, body: string, signal: AbortSignal) {
    const { status } = await this.request(
      "POST",
      dispatchRoutes.comments(reference),
      signal,
      commentBody(body),
    );

    if (status === 404 || status === 409) {
      throw new DispatchApiError(status, "The comment was not recorded");
    }
  }
}
