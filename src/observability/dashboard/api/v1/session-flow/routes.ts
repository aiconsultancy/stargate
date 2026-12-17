import { hostname } from "node:os";
import type {
  HistoryEntriesInput,
  HistoryEntryPage,
  HistoryFileDiff,
} from "../../../../../shared/session-history";
import type { DashboardFleetSource } from "../../../dashboard-source";
import type { ApiV1Config, Registration } from "../features";
import type { V1Activity, V1Backend } from "../types";
import { correlateSessionFlow, parseSessionFlowAge } from "./correlate";
import { projectSessionDiff } from "./diff";
import { parseTranscriptQuery, projectTranscript } from "./transcript";
import type {
  SessionFlowAgentInput,
  SessionFlowChildSession,
  SessionFlowCrewMemberInput,
  SessionFlowCrewTaskInput,
  SessionFlowDispatchInput,
  SessionFlowJobInput,
  V1SessionDiff,
  V1SessionFlow,
  V1SessionFlowAge,
  V1SessionFlowStatus,
  V1SessionTranscript,
} from "./types";

/**
 * Operator-only Session Flow routes:
 * - `/api/v1/session-flow`
 * - `/api/v1/session-flow/sessions/{sessionId}/transcript`
 * - `/api/v1/session-flow/sessions/{sessionId}/diff`
 */
export const sessionFlowRoute =
  /^\/api\/v1\/session-flow(?:\/sessions\/([^/]+)\/(transcript|diff))?$/;

export type SessionFlowRead =
  | number
  | V1SessionFlow
  | V1SessionTranscript
  | V1SessionDiff;

export type SessionFlowApi = {
  read(
    pathname: string,
    query: URLSearchParams,
    signal: AbortSignal,
  ): Promise<SessionFlowRead>;
};

export type SessionOwner = {
  agentId: string;
  member: string | null;
  backend: V1Backend;
  diffsSupported: boolean;
};

export type SessionFlowSource = {
  flow(age: V1SessionFlowAge, signal: AbortSignal): Promise<V1SessionFlow>;
  owner(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<SessionOwner | undefined>;
  entries(
    agentId: string,
    input: HistoryEntriesInput,
    signal: AbortSignal,
  ): Promise<HistoryEntryPage | undefined>;
  diff(
    agentId: string,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<
    | {
        supported: boolean;
        files: readonly HistoryFileDiff[];
        totalFiles: number;
        truncated?: true;
      }
    | undefined
  >;
};

const MAX_SESSION_ID_LENGTH = 512;

function decodeSegment(encoded: string): string | undefined {
  try {
    const id = decodeURIComponent(encoded);

    if (
      !id ||
      id.length > MAX_SESSION_ID_LENGTH ||
      id === "." ||
      id === ".." ||
      /[/\\\p{Cc}]/u.test(id)
    ) {
      return;
    }

    return id;
  } catch {
    return;
  }
}

function parseFlowQuery(query: URLSearchParams): V1SessionFlowAge | undefined {
  let rawAge: string | null = null;

  for (const [key, value] of query) {
    if (key !== "age" || rawAge !== null) {
      return;
    }

    rawAge = value;
  }

  return parseSessionFlowAge(rawAge);
}

/** Build the operator-only Session Flow HTTP handler over `source`. */
export function createSessionFlowApi(
  source: SessionFlowSource,
): SessionFlowApi {
  return {
    async read(pathname, query, signal) {
      const match = sessionFlowRoute.exec(pathname);

      if (!match) {
        return 404;
      }

      const rawSession = match[1];
      const subroute = match[2];

      if (rawSession === undefined) {
        const age = parseFlowQuery(query);

        if (!age) {
          return 400;
        }

        return source.flow(age, signal);
      }

      const sessionId = decodeSegment(rawSession);

      if (!sessionId) {
        return 404;
      }

      if (subroute === "transcript") {
        const parsed = parseTranscriptQuery(query);

        if (!parsed) {
          return 400;
        }

        const owner = await source.owner(sessionId, signal);

        if (!owner) {
          return 404;
        }

        const page = await source.entries(
          owner.agentId,
          {
            sessionID: sessionId,
            limit: parsed.limit,
            order: "desc",
            detail: parsed.detail,
            ...(parsed.cursor !== undefined && { cursor: parsed.cursor }),
          },
          signal,
        );

        if (!page) {
          return 404;
        }

        return projectTranscript({
          sessionId,
          agentId: owner.agentId,
          member: owner.member,
          backend: owner.backend,
          detail: parsed.detail,
          diffsSupported: owner.diffsSupported,
          page: {
            ...page,
            entries: page.entries.toReversed(),
          },
        });
      }

      if (subroute === "diff") {
        if ([...query.keys()].length > 0) {
          return 400;
        }

        const owner = await source.owner(sessionId, signal);

        if (!owner) {
          return 404;
        }

        const diff = await source.diff(owner.agentId, sessionId, signal);

        if (!diff) {
          return 404;
        }

        return projectSessionDiff({
          sessionId,
          agentId: owner.agentId,
          supported: diff.supported,
          files: diff.files,
          totalFiles: diff.totalFiles,
          ...(diff.truncated && { truncated: true as const }),
        });
      }

      return 404;
    },
  };
}

export type RuntimeFlowJobRow = {
  id: number;
  eventId: string;
  botKey: string;
  channel: string;
  ircRequestChannel: string | null;
  thread: string;
  replyParent: string | null;
  user: string;
  status: "queued" | "running" | "responding" | "done" | "failed";
  failure: string | null;
  input: string | null;
  pinnedSession: string | null;
  sessionId: string | null;
  received: number | null;
  progressAt: number | null;
  snippet: string;
};

export type SessionFlowRuntimeDeps = {
  dashboard: DashboardFleetSource;
  config: () => ApiV1Config;
  /** Resolve a registration's store `botKey`. */
  botKey: (registration: Registration) => string | undefined;
  /** Read bounded recent jobs for one bot namespace. */
  recentJobs: (botKey: string, limit: number) => readonly RuntimeFlowJobRow[];
  /** Read bounded recent fleet dispatches across configured FleetControl ledgers. */
  recentDispatches: (limit: number) => readonly SessionFlowDispatchInput[];
  now?: () => number;
};

function allRegistrations(config: ApiV1Config): Registration[] {
  return [
    ...config.bots.map((bot): Registration => ({ kind: "slack", config: bot })),
    ...(config.irc ?? []).map((irc): Registration => ({
      kind: "irc",
      config: irc,
    })),
    ...(config.teams ?? []).map((team): Registration => ({
      kind: "teams",
      config: team,
    })),
  ];
}

function registrationRole(registration: Registration) {
  return registration.kind !== "slack" &&
    registration.config.fleetPolicy?.role === "rear_admiral"
    ? ("rear_admiral" as const)
    : ("captain" as const);
}

function registrationModel({ config }: Registration): string | null {
  const backend = config.backend;

  if (backend.type === "opencode") {
    return backend.model
      ? `${backend.model.providerID}/${backend.model.id}`
      : null;
  }

  return backend.type === "module" ? null : (backend.model ?? null);
}

function mapQueueStatus(queue: {
  running: number;
  queued: number;
  responding: number;
}): V1SessionFlowStatus {
  if (queue.running > 0 || queue.responding > 0) {
    return "streaming";
  }

  if (queue.queued > 0) {
    return "queued";
  }

  return "idle";
}

function mapCrewActivity(activity: V1Activity): V1SessionFlowStatus {
  switch (activity) {
    case "running":
      return "streaming";
    case "uncertain":
      return "active";
    case "queued":
      return "queued";
    case "idle":
      return "idle";
    default:
      return "completed";
  }
}

function deriveCrewActivity(
  contexts: readonly {
    current: { status: string } | null;
    queuedCount: number;
    provisioned: string;
    lastOutcome: { status: string } | null;
  }[],
): V1Activity {
  if (
    contexts.some(
      (ctx) =>
        ctx.current !== null &&
        (ctx.current.status === "dispatching" ||
          ctx.current.status === "running" ||
          ctx.current.status === "cancelling"),
    )
  ) {
    return "running";
  }

  if (
    contexts.some(
      (ctx) =>
        ctx.lastOutcome?.status === "uncertain" ||
        ctx.current?.status === "uncertain",
    )
  ) {
    return "uncertain";
  }

  if (contexts.some((ctx) => !ctx.current && ctx.queuedCount > 0)) {
    return "queued";
  }

  return contexts.some((ctx) => ctx.provisioned === "ready")
    ? "idle"
    : "unprovisioned";
}

type FleetShipSample = Awaited<
  ReturnType<DashboardFleetSource["fleetWithCrew"]>
>["ships"][number];

async function collectRegistrationFlowData(
  reg: Registration,
  fleetName: string,
  ship: FleetShipSample | undefined,
  deps: SessionFlowRuntimeDeps,
  signal: AbortSignal,
): Promise<{
  agent: SessionFlowAgentInput;
  crew: SessionFlowCrewMemberInput[];
  crewTasks: SessionFlowCrewTaskInput[];
  jobs: SessionFlowJobInput[];
}> {
  const id = reg.config.id;
  const backend = deps.dashboard.fleetBackend(id);
  const botKey = deps.botKey(reg) ?? id;
  const regJobs = deps.recentJobs(botKey, 100);

  const jobs: SessionFlowJobInput[] = regJobs.map((row) => ({
    ...row,
    agentId: id,
    transport: reg.kind,
  }));

  const latestSession =
    backend?.sessionID ??
    regJobs.find((row) => row.pinnedSession !== null)?.pinnedSession ??
    regJobs.find((row) => row.sessionId !== null)?.sessionId ??
    null;

  const queue = ship?.summary.queue ?? {
    queued: 0,
    running: 0,
    responding: 0,
    done: 0,
    failed: 0,
  };

  const status = mapQueueStatus(queue);
  const role = registrationRole(reg);
  const name = reg.config.displayName ?? id;

  const agent: SessionFlowAgentInput = {
    id,
    botKey,
    name,
    shipName: role === "rear_admiral" ? fleetName : name,
    role,
    transport: reg.kind,
    backend: reg.config.backend.type,
    model: registrationModel(reg),
    sessionId: latestSession,
    status,
    summary: `${reg.kind} · ${status}`,
    createdAt: null,
    updatedAt: regJobs[0]?.progressAt ?? regJobs[0]?.received ?? null,
    streamSupported:
      reg.config.backend.type === "opencode" ||
      reg.config.backend.type === "claude",
  };

  const turns = backend?.crewTurns
    ? await backend.crewTurns({}, signal).catch(() => {})
    : undefined;

  const peerByMember = new Map<string, string>();

  for (const peer of turns?.peers ?? []) {
    if (!peerByMember.has(peer.member)) {
      peerByMember.set(peer.member, peer.workerSessionID);
    }
  }

  const crewTasks: SessionFlowCrewTaskInput[] = (turns?.tasks ?? []).map(
    (task) => ({
      agentId: id,
      taskID: task.taskID,
      member: task.member,
      project: task.project,
      workerSessionID: task.workerSessionID,
      originCaptainID: task.originCaptainID,
      originInputID: task.originInputID ?? null,
      status: task.status,
      inputIDs: task.inputIDs,
    }),
  );

  const crewRoots = backend?.history
    ? await backend.history.roots(signal).catch(() => [])
    : [];

  const rootByMember = new Map(
    crewRoots
      .filter((session) => session.kind === "crew" && Boolean(session.member))
      .map((session) => [session.member ?? "", session]),
  );

  const crew: SessionFlowCrewMemberInput[] = (ship?.members ?? []).map(
    (member) => {
      const activity = deriveCrewActivity(member.contexts);
      const current = member.contexts.find((ctx) => ctx.current)?.current;
      const root = rootByMember.get(member.id);
      const sessionId = peerByMember.get(member.id) ?? root?.id ?? null;

      const backendKind =
        member.contexts[0]?.backend ??
        (root?.harness === "pi-durable" ? "pi-durable" : "opencode");

      const configured = ship?.metadata?.contexts.find(
        (entry) => entry.member === member.id,
      );

      const summaryText =
        current?.summary && current.summary.length > 0
          ? current.summary
          : activity;

      return {
        agentId: id,
        shipName: name,
        member: member.id,
        name: member.name,
        backend: backendKind,
        model: configured?.model ?? root?.model ?? null,
        sessionId,
        status: mapCrewActivity(activity),
        summary: summaryText,
        createdAt: root?.createdAt ?? null,
        updatedAt:
          current?.updatedAt ?? current?.startedAt ?? root?.updatedAt ?? null,
        streamSupported: backendKind === "opencode",
      };
    },
  );

  return { agent, crew, crewTasks, jobs };
}

function createConcurrencyLimiter(limit: number) {
  let active = 0;
  const waiters: (() => void)[] = [];

  const acquire = (signal: AbortSignal): Promise<void> => {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    }

    if (active < limit) {
      active += 1;

      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = waiters.indexOf(grant);

        if (index !== -1) {
          waiters.splice(index, 1);
        }

        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException("Aborted", "AbortError"),
        );
      };

      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        active += 1;
        resolve();
      };

      signal.addEventListener("abort", onAbort, { once: true });
      waiters.push(grant);
    });
  };

  const release = () => {
    active -= 1;
    const next = waiters.shift();
    next?.();
  };

  return async <T>(
    signal: AbortSignal,
    work: (reading: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    await acquire(signal);

    try {
      return await work(signal);
    } finally {
      release();
    }
  };
}

/** Compose the runtime `SessionFlowSource` backed by `dashboardSource`, `store`, and `FleetControl`. */
export function createRuntimeSessionFlowSource(
  deps: SessionFlowRuntimeDeps,
): SessionFlowSource {
  const now = deps.now ?? Date.now;
  const limitChildRead = createConcurrencyLimiter(4);

  return {
    async flow(age, signal) {
      const config = deps.config();
      const fleetName = config.api?.fleetName ?? hostname();
      const regs = allRegistrations(config);
      const selected = new Set(regs.map((reg) => reg.config.id));
      const fleet = await deps.dashboard.fleetWithCrew(signal, selected);

      const shipById = new Map(
        fleet.ships.map((entry) => [entry.summary.id, entry]),
      );

      const collected = await Promise.all(
        regs.map((reg) =>
          collectRegistrationFlowData(
            reg,
            fleetName,
            shipById.get(reg.config.id),
            deps,
            signal,
          ),
        ),
      );

      const agents = collected.map((item) => item.agent);
      const crew = collected.flatMap((item) => item.crew);
      const crewTasks = collected.flatMap((item) => item.crewTasks);
      const jobs = collected.flatMap((item) => item.jobs);
      const dispatches = deps.recentDispatches(200);

      const readChildren = async (
        agentId: string,
        parentID: string,
        updatedSince: number | undefined,
        readingSignal: AbortSignal,
      ): Promise<readonly SessionFlowChildSession[]> =>
        limitChildRead(readingSignal, async (reading) => {
          const page = await deps.dashboard.children(
            agentId,
            {
              parentID,
              limit: 25,
              ...(updatedSince !== undefined && { updatedSince }),
            },
            reading,
          );

          return (page?.sessions ?? []).map((child) => ({
            id: child.id,
            ...(child.parentID !== undefined && {
              parentID: child.parentID,
            }),
            ...(child.title !== undefined && { title: child.title }),
            ...(child.agent !== undefined && { agent: child.agent }),
            ...(child.model !== undefined && { model: child.model }),
            ...(child.createdAt !== undefined && {
              createdAt: child.createdAt,
            }),
            ...(child.updatedAt !== undefined && {
              updatedAt: child.updatedAt,
            }),
          }));
        });

      return correlateSessionFlow({
        fleetName,
        age,
        now: now(),
        agents,
        crew,
        crewTasks,
        jobs,
        dispatches,
        readChildren,
        signal,
      });
    },

    owner(sessionId, signal) {
      return (
        deps.dashboard.findSessionOwner?.(sessionId, signal) ??
        Promise.resolve(undefined)
      );
    },

    entries(agentId, input, signal) {
      return (
        deps.dashboard.entries?.(agentId, input, signal) ??
        Promise.resolve(undefined)
      );
    },

    diff(agentId, sessionId, signal) {
      return (
        deps.dashboard.sessionDiff?.(agentId, sessionId, signal) ??
        Promise.resolve(undefined)
      );
    },
  };
}
