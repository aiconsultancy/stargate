import { API_V1_VERSION, type V1Transport } from "../types";
import type {
  SessionFlowAgentInput,
  SessionFlowChildReader,
  SessionFlowChildSession,
  SessionFlowCrewMemberInput,
  SessionFlowCrewTaskInput,
  SessionFlowDispatchInput,
  SessionFlowJobInput,
  V1SessionFlow,
  V1SessionFlowAge,
  V1SessionFlowEdge,
  V1SessionFlowNode,
  V1SessionFlowStatus,
  V1SessionFlowThread,
} from "./types";

const HOUR_MS = 3_600_000;

const AGE_WINDOWS_MS: Record<V1SessionFlowAge, number | null> = {
  "1h": HOUR_MS,
  "6h": 6 * HOUR_MS,
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  all: null,
};

/** Maximum recursive child nesting depth surfaced on the canvas. */
export const MAX_FLOW_CHILD_DEPTH = 4;

/** Maximum child sessions walked per fleet snapshot to bound read cost. */
export const MAX_FLOW_CHILDREN = 200;

function nonEmpty(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();

  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

/** Parse an `age` query parameter into a valid age window, or undefined. */
export function parseSessionFlowAge(
  raw: string | null,
): V1SessionFlowAge | undefined {
  if (raw === null || raw === "") {
    return "24h";
  }

  switch (raw.toLowerCase()) {
    case "1h":
      return "1h";
    case "6h":
      return "6h";
    case "24h":
      return "24h";
    case "7d":
      return "7d";
    case "all":
      return "all";
    default:
      return;
  }
}

export function ageCutoff(age: V1SessionFlowAge, now: number): number | null {
  const span = AGE_WINDOWS_MS[age];

  return span === null ? null : Math.max(0, now - span);
}

export type CanonicalThread = {
  id: string;
  transport: V1Transport;
  channel: string;
  rootId: string;
};

/**
 * Extract canonical thread identity for one gateway job:
 * - IRC: `ircRequestChannel ?? channel` and `replyParent ?? thread` (`+draft/reply` root)
 * - Teams: `channel` and `replyParent ?? thread` (`replyToId` root)
 * - Slack: `channel` and `thread` (`thread_ts`)
 */
export function canonicalJobThread(
  job: Pick<
    SessionFlowJobInput,
    "transport" | "channel" | "ircRequestChannel" | "thread" | "replyParent"
  >,
): CanonicalThread | undefined {
  const channel =
    job.transport === "irc"
      ? (job.ircRequestChannel ?? job.channel).trim()
      : job.channel.trim();

  const rootId = (
    job.transport === "slack" ? job.thread : (job.replyParent ?? job.thread)
  ).trim();

  if (!channel || !rootId) {
    return;
  }

  return {
    id: `${job.transport}:${channel}:${rootId}`,
    transport: job.transport,
    channel,
    rootId,
  };
}

/**
 * Extract canonical thread identity from a Stargate prompt source header
 * (`s=<transport>;c=<channel>;t=<thread>;m=<msg>;u=<user>[;r=<root>]`).
 */
export function parseSourceLineThread(
  text: string,
): CanonicalThread | undefined {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";

  if (!firstLine.startsWith("s=")) {
    return;
  }

  let transport: V1Transport | undefined;
  let channel: string | undefined;
  let thread: string | undefined;
  let replyParent: string | undefined;

  for (const part of firstLine.split(";")) {
    const idx = part.indexOf("=");

    if (idx <= 0) {
      continue;
    }

    const key = part.slice(0, idx);
    const raw = part.slice(idx + 1);

    let decoded: string;

    try {
      decoded = decodeURIComponent(raw);
    } catch {
      continue;
    }

    if (
      key === "s" &&
      (decoded === "irc" || decoded === "slack" || decoded === "teams")
    ) {
      transport = decoded;
    } else if (key === "c") {
      channel = decoded;
    } else if (key === "t") {
      thread = decoded;
    } else if (key === "r") {
      replyParent = decoded;
    }
  }

  if (!transport || !channel) {
    return;
  }

  const rootId = (
    transport === "slack" ? thread : (replyParent ?? thread)
  )?.trim();

  if (!rootId) {
    return;
  }

  return {
    id: `${transport}:${channel}:${rootId}`,
    transport,
    channel,
    rootId,
  };
}

function mapJobStatus(
  status: SessionFlowJobInput["status"],
  failure: string | null,
): V1SessionFlowStatus {
  if (status === "running" || status === "responding") {
    return "streaming";
  }

  if (status === "queued") {
    return "queued";
  }

  if (status === "failed" || failure !== null) {
    return "failed";
  }

  return "completed";
}

function mapTaskStatus(status: string): V1SessionFlowStatus {
  switch (status) {
    case "dispatching":
    case "running":
    case "cancelling":
      return "streaming";
    case "queued":
      return "queued";
    case "uncertain":
      return "active";
    case "abandoned":
    case "cancelled":
      return "failed";
    default:
      return "completed";
  }
}

const STATUS_PRIORITY: Record<V1SessionFlowStatus, number> = {
  streaming: 5,
  active: 4,
  queued: 3,
  failed: 2,
  completed: 1,
  idle: 0,
};

function mergeStatus(
  a: V1SessionFlowStatus,
  b: V1SessionFlowStatus,
): V1SessionFlowStatus {
  return STATUS_PRIORITY[b] > STATUS_PRIORITY[a] ? b : a;
}

function isLiveStatus(status: V1SessionFlowStatus): boolean {
  return status === "streaming" || status === "active";
}

function jobTimestamp(job: SessionFlowJobInput): number | null {
  return job.progressAt ?? job.received ?? null;
}

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) {
    return b;
  }

  if (b === null) {
    return a;
  }

  return Math.max(a, b);
}

function minTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) {
    return b;
  }

  if (b === null) {
    return a;
  }

  return Math.min(a, b);
}

export type CorrelateSessionFlowInput = {
  fleetName: string;
  age: V1SessionFlowAge;
  now: number;
  agents: readonly SessionFlowAgentInput[];
  crew: readonly SessionFlowCrewMemberInput[];
  crewTasks: readonly SessionFlowCrewTaskInput[];
  jobs: readonly SessionFlowJobInput[];
  dispatches: readonly SessionFlowDispatchInput[];
  readChildren?: SessionFlowChildReader;
  signal: AbortSignal;
};

type ThreadAccumulator = {
  thread: CanonicalThread;
  title: string;
  status: V1SessionFlowStatus;
  summary: string;
  createdAt: number | null;
  updatedAt: number | null;
  participants: Set<string>;
  edges: Map<string, V1SessionFlowEdge>;
  nodeWindows: Map<string, { start: number | null; end: number | null }>;
};

type HierarchyIndex = {
  nodes: V1SessionFlowNode[];
  nodeById: Map<string, V1SessionFlowNode>;
  nodeBySessionId: Map<string, V1SessionFlowNode>;
  agentNodeById: Map<string, V1SessionFlowNode>;
  agentNodeByBotKey: Map<string, V1SessionFlowNode>;
  crewNodeByKey: Map<string, V1SessionFlowNode>;
};

type CorrelationState = {
  threads: Map<string, ThreadAccumulator>;
  jobThreadByEvent: Map<string, string>;
  jobThreadByInput: Map<string, string>;
  captainInputThread: Map<string, string>;
  nodeThreads: Map<string, Set<string>>;
};

function registerNode(index: HierarchyIndex, node: V1SessionFlowNode) {
  index.nodeById.set(node.id, node);

  if (node.sessionId) {
    index.nodeBySessionId.set(node.sessionId, node);
  }
}

function buildHierarchy(
  agents: readonly SessionFlowAgentInput[],
  crew: readonly SessionFlowCrewMemberInput[],
): HierarchyIndex {
  const index: HierarchyIndex = {
    nodes: [],
    nodeById: new Map(),
    nodeBySessionId: new Map(),
    agentNodeById: new Map(),
    agentNodeByBotKey: new Map(),
    crewNodeByKey: new Map(),
  };

  const admiral = agents.find((agent) => agent.role === "rear_admiral");

  const admiralNodeId = admiral
    ? (admiral.sessionId ?? `agent:${admiral.id}`)
    : null;

  for (const agent of agents) {
    const id = agent.sessionId ?? `agent:${agent.id}`;

    const parentId =
      agent.role === "captain" && admiralNodeId && admiralNodeId !== id
        ? admiralNodeId
        : null;

    const node: V1SessionFlowNode = {
      id,
      sessionId: agent.sessionId,
      agentId: agent.id,
      member: null,
      name: agent.name,
      shipName: agent.shipName,
      role: agent.role,
      parentId,
      parentSessionId: null,
      depth: 0,
      backend: agent.backend,
      model: agent.model,
      status: agent.status,
      summary: agent.summary,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      diffsSupported: agent.backend === "opencode" && agent.sessionId !== null,
      streamSupported: agent.streamSupported,
      children: [],
    };

    index.nodes.push(node);
    registerNode(index, node);
    index.agentNodeById.set(agent.id, node);
    index.agentNodeByBotKey.set(agent.botKey, node);
  }

  for (const member of crew) {
    const captain = index.agentNodeById.get(member.agentId);
    const id = member.sessionId ?? `crew:${member.agentId}:${member.member}`;

    const node: V1SessionFlowNode = {
      id,
      sessionId: member.sessionId,
      agentId: member.agentId,
      member: member.member,
      name: member.name,
      shipName: member.shipName,
      role: "crew",
      parentId: captain?.id ?? null,
      parentSessionId: null,
      depth: 0,
      backend: member.backend,
      model: member.model,
      status: member.status,
      summary: member.summary,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      diffsSupported:
        member.backend === "opencode" && member.sessionId !== null,
      streamSupported: member.streamSupported,
      children: [],
    };

    index.nodes.push(node);
    registerNode(index, node);
    index.crewNodeByKey.set(`${member.agentId}:${member.member}`, node);
  }

  return index;
}

function childStatus(
  child: SessionFlowChildSession,
  now: number,
): V1SessionFlowStatus {
  if (child.active) {
    return "streaming";
  }

  if (child.updatedAt !== undefined && now - child.updatedAt <= 60_000) {
    return "active";
  }

  return "completed";
}

function buildChildNode(
  parent: V1SessionFlowNode,
  child: SessionFlowChildSession,
  depth: number,
  status: V1SessionFlowStatus,
): V1SessionFlowNode {
  const title = nonEmpty(child.title);
  const agent = nonEmpty(child.agent);
  const fallbackName = depth === 1 ? "Sub-agent" : "Sub-session";

  const fallbackSummary =
    depth === 1 ? "Spawned child sub-agent" : "Nested child sub-session";

  return {
    id: child.id,
    sessionId: child.id,
    agentId: parent.agentId,
    member: parent.member,
    name: title ?? agent ?? fallbackName,
    shipName: parent.shipName,
    role: depth === 1 ? "subagent" : "subsession",
    parentId: parent.id,
    parentSessionId: parent.sessionId,
    depth,
    backend: parent.backend,
    model: child.model ?? parent.model,
    status,
    summary: title ?? fallbackSummary,
    createdAt: child.createdAt ?? null,
    updatedAt: child.updatedAt ?? child.createdAt ?? null,
    diffsSupported: parent.backend === "opencode",
    streamSupported: parent.streamSupported,
    children: [],
  };
}

async function expandHierarchyChildren(
  index: HierarchyIndex,
  readChildren: SessionFlowChildReader,
  cutoff: number | null,
  now: number,
  signal: AbortSignal,
): Promise<void> {
  const visited = new Set<string>(
    index.nodes.flatMap((node) => (node.sessionId ? [node.sessionId] : [])),
  );

  let remaining = MAX_FLOW_CHILDREN;

  const expand = async (
    parent: V1SessionFlowNode,
    depth: number,
  ): Promise<void> => {
    if (!parent.sessionId || depth > MAX_FLOW_CHILD_DEPTH || remaining <= 0) {
      return;
    }

    signal.throwIfAborted();
    let rawChildren: readonly SessionFlowChildSession[];

    try {
      rawChildren = await readChildren(
        parent.agentId,
        parent.sessionId,
        cutoff ?? undefined,
        signal,
      );
    } catch {
      signal.throwIfAborted();

      return;
    }

    for (const child of rawChildren) {
      if (remaining <= 0 || visited.has(child.id)) {
        continue;
      }

      const status = childStatus(child, now);
      const stamp = child.updatedAt ?? child.createdAt ?? null;

      if (
        cutoff !== null &&
        !isLiveStatus(status) &&
        stamp !== null &&
        stamp < cutoff
      ) {
        continue;
      }

      visited.add(child.id);
      remaining--;
      const childNode = buildChildNode(parent, child, depth, status);
      parent.children.push(childNode);
      registerNode(index, childNode);

      if (depth < MAX_FLOW_CHILD_DEPTH && remaining > 0) {
        await expand(childNode, depth + 1);
      }
    }
  };

  for (const root of index.nodes) {
    if (remaining <= 0) {
      break;
    }

    await expand(root, 1);
  }
}

function addThreadEdge(
  acc: ThreadAccumulator,
  edge: Omit<V1SessionFlowEdge, "id" | "threadId">,
) {
  const key = `${edge.source}->${edge.target}:${edge.kind}`;
  const existing = acc.edges.get(key);

  if (existing) {
    existing.active ||= edge.active;

    if (!existing.label && edge.label) {
      existing.label = edge.label;
    }

    return;
  }

  acc.edges.set(key, {
    id: `edge:${acc.thread.id}:${key}`,
    threadId: acc.thread.id,
    ...edge,
  });
}

function getOrCreateThread(
  state: CorrelationState,
  thread: CanonicalThread,
  titleHint: string,
  status: V1SessionFlowStatus,
  at: number | null,
): ThreadAccumulator {
  const existing = state.threads.get(thread.id);

  if (existing) {
    existing.status = mergeStatus(existing.status, status);
    existing.createdAt = minTimestamp(existing.createdAt, at);
    existing.updatedAt = maxTimestamp(existing.updatedAt, at);

    if (!existing.title && titleHint) {
      existing.title = titleHint;
    }

    return existing;
  }

  const created: ThreadAccumulator = {
    thread,
    title: titleHint,
    status,
    summary:
      nonEmpty(titleHint) ??
      `${thread.transport.toUpperCase()} ${thread.channel}`,
    createdAt: at,
    updatedAt: at,
    participants: new Set<string>(),
    edges: new Map<string, V1SessionFlowEdge>(),
    nodeWindows: new Map(),
  };

  state.threads.set(thread.id, created);

  return created;
}

function trackNodeInThread(
  state: CorrelationState,
  acc: ThreadAccumulator,
  nodeId: string,
  at: number | null,
) {
  acc.participants.add(nodeId);
  const current = acc.nodeWindows.get(nodeId) ?? { start: null, end: null };
  current.start = minTimestamp(current.start, at);
  current.end = maxTimestamp(current.end, at);
  acc.nodeWindows.set(nodeId, current);

  const set = state.nodeThreads.get(nodeId) ?? new Set<string>();
  set.add(acc.thread.id);
  state.nodeThreads.set(nodeId, set);
}

function correlateDirectJobs(
  index: HierarchyIndex,
  state: CorrelationState,
  jobs: readonly SessionFlowJobInput[],
  dispatchTargets: ReadonlySet<string>,
): Map<string, SessionFlowJobInput> {
  const ordered = [...jobs].toSorted((a, b) => a.id - b.id);
  const dispatchJobs = new Map<string, SessionFlowJobInput>();

  for (const job of ordered) {
    const eventKey = `${job.botKey}:${job.eventId}`;

    if (dispatchTargets.has(eventKey)) {
      dispatchJobs.set(eventKey, job);
      continue;
    }

    const canonical = canonicalJobThread(job);

    if (!canonical) {
      continue;
    }

    const node =
      (job.pinnedSession
        ? index.nodeBySessionId.get(job.pinnedSession)
        : undefined) ??
      (job.sessionId ? index.nodeBySessionId.get(job.sessionId) : undefined) ??
      index.agentNodeByBotKey.get(job.botKey) ??
      index.agentNodeById.get(job.agentId);

    if (!node) {
      continue;
    }

    const status = mapJobStatus(job.status, job.failure);
    const at = jobTimestamp(job);

    const title =
      nonEmpty(job.snippet) ?? `${canonical.channel} · ${canonical.rootId}`;

    const acc = getOrCreateThread(state, canonical, title, status, at);
    trackNodeInThread(state, acc, node.id, at);
    node.updatedAt = maxTimestamp(node.updatedAt, at);
    state.jobThreadByEvent.set(eventKey, canonical.id);

    if (job.input) {
      state.jobThreadByInput.set(`${job.botKey}:${job.input}`, canonical.id);

      if (node.sessionId) {
        state.captainInputThread.set(
          `${node.sessionId}:${job.input}`,
          canonical.id,
        );
      }
    }
  }

  return dispatchJobs;
}

function correlateDispatches(
  index: HierarchyIndex,
  state: CorrelationState,
  dispatches: readonly SessionFlowDispatchInput[],
  dispatchJobs: ReadonlyMap<string, SessionFlowJobInput>,
) {
  for (const dispatch of dispatches.toReversed()) {
    const originEventKey = `${dispatch.origin.botKey}:${dispatch.origin.eventId}`;
    const originInputKey = `${dispatch.origin.botKey}:${dispatch.origin.inputID}`;

    const threadId =
      state.jobThreadByEvent.get(originEventKey) ??
      state.jobThreadByInput.get(originInputKey) ??
      state.captainInputThread.get(
        `${dispatch.origin.sessionID}:${dispatch.origin.inputID}`,
      );

    const originNode =
      index.nodeBySessionId.get(dispatch.origin.sessionID) ??
      index.agentNodeByBotKey.get(dispatch.origin.botKey);

    const targetNode =
      index.nodeBySessionId.get(dispatch.target.sessionID) ??
      (dispatch.targetBotKey
        ? index.agentNodeByBotKey.get(dispatch.targetBotKey)
        : undefined);

    const targetJob =
      dispatch.targetBotKey && dispatch.targetEvent
        ? dispatchJobs.get(`${dispatch.targetBotKey}:${dispatch.targetEvent}`)
        : undefined;

    let acc = threadId ? state.threads.get(threadId) : undefined;

    if (!acc && targetJob) {
      const fallback = canonicalJobThread(targetJob);

      if (fallback) {
        acc = getOrCreateThread(
          state,
          fallback,
          nonEmpty(targetJob.snippet) ??
            `${fallback.channel} · ${fallback.rootId}`,
          mapJobStatus(targetJob.status, targetJob.failure),
          jobTimestamp(targetJob) ?? dispatch.receivedAt,
        );
      }
    }

    if (!acc) {
      continue;
    }

    const at =
      (targetJob ? jobTimestamp(targetJob) : null) ?? dispatch.receivedAt;

    const dispatchActive =
      dispatch.outcome === null &&
      (targetJob
        ? isLiveStatus(mapJobStatus(targetJob.status, targetJob.failure))
        : true);

    if (originNode) {
      trackNodeInThread(state, acc, originNode.id, dispatch.receivedAt ?? at);
    }

    if (targetNode) {
      trackNodeInThread(state, acc, targetNode.id, at);

      if (dispatch.targetBotKey && dispatch.targetEvent) {
        state.jobThreadByEvent.set(
          `${dispatch.targetBotKey}:${dispatch.targetEvent}`,
          acc.thread.id,
        );
      }

      if (dispatch.targetBotKey && dispatch.targetInput) {
        state.jobThreadByInput.set(
          `${dispatch.targetBotKey}:${dispatch.targetInput}`,
          acc.thread.id,
        );
      }

      if (dispatch.targetInput && targetNode.sessionId) {
        state.captainInputThread.set(
          `${targetNode.sessionId}:${dispatch.targetInput}`,
          acc.thread.id,
        );
      }

      if (targetJob?.input && targetNode.sessionId) {
        state.captainInputThread.set(
          `${targetNode.sessionId}:${targetJob.input}`,
          acc.thread.id,
        );
      }
    }

    if (originNode && targetNode && originNode.id !== targetNode.id) {
      addThreadEdge(acc, {
        source: originNode.id,
        target: targetNode.id,
        label: targetNode.shipName ?? targetNode.name,
        active: dispatchActive,
        kind: "dispatch",
      });
    }

    if (dispatchActive) {
      acc.status = mergeStatus(acc.status, "streaming");
    }

    acc.updatedAt = maxTimestamp(acc.updatedAt, at);
  }
}

function correlateCrewTasks(
  index: HierarchyIndex,
  state: CorrelationState,
  crewTasks: readonly SessionFlowCrewTaskInput[],
) {
  for (const task of crewTasks) {
    if (!task.originInputID) {
      continue;
    }

    const captainNode =
      index.nodeBySessionId.get(task.originCaptainID) ??
      index.agentNodeById.get(task.agentId);

    const crewNode =
      index.nodeBySessionId.get(task.workerSessionID) ??
      index.crewNodeByKey.get(`${task.agentId}:${task.member}`);

    if (!captainNode || !crewNode) {
      continue;
    }

    const threadId = state.captainInputThread.get(
      `${task.originCaptainID}:${task.originInputID}`,
    );

    const acc = threadId ? state.threads.get(threadId) : undefined;

    if (!acc) {
      continue;
    }

    const taskStatus = mapTaskStatus(task.status);
    trackNodeInThread(state, acc, captainNode.id, crewNode.updatedAt);
    trackNodeInThread(state, acc, crewNode.id, crewNode.updatedAt);
    addThreadEdge(acc, {
      source: captainNode.id,
      target: crewNode.id,
      label: task.project ? `${task.member} · ${task.project}` : task.member,
      active: isLiveStatus(taskStatus),
      kind: "task",
    });

    acc.status = mergeStatus(acc.status, taskStatus);
    acc.updatedAt = maxTimestamp(acc.updatedAt, crewNode.updatedAt);
  }
}

function attachChildrenToThread(
  state: CorrelationState,
  parent: V1SessionFlowNode,
  acc: ThreadAccumulator,
) {
  for (const child of parent.children) {
    const active = isLiveStatus(child.status);
    trackNodeInThread(state, acc, child.id, child.updatedAt ?? child.createdAt);
    addThreadEdge(acc, {
      source: parent.id,
      target: child.id,
      label: child.role === "subagent" ? "sub-agent" : "sub-session",
      active,
      kind: child.role === "subagent" ? "subagent" : "subsession",
    });
    acc.status = mergeStatus(acc.status, child.status);
    acc.updatedAt = maxTimestamp(acc.updatedAt, child.updatedAt);
    attachChildrenToThread(state, child, acc);
  }
}

function matchChildThread(
  state: CorrelationState,
  parent: V1SessionFlowNode,
  child: V1SessionFlowNode,
): ThreadAccumulator | undefined {
  const candidateIds = state.nodeThreads.get(parent.id);

  if (!candidateIds || candidateIds.size === 0) {
    return;
  }

  if (candidateIds.size === 1) {
    const [only] = candidateIds;

    return only ? state.threads.get(only) : undefined;
  }

  const childAt = child.createdAt ?? child.updatedAt;

  if (childAt === null) {
    return;
  }

  let best: ThreadAccumulator | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const id of candidateIds) {
    const candidate = state.threads.get(id);
    const window = candidate?.nodeWindows.get(parent.id);

    if (!candidate || !window) {
      continue;
    }

    const start = window.start ?? candidate.createdAt;
    const end = window.end ?? candidate.updatedAt ?? start;

    if (start === null || end === null) {
      continue;
    }

    if (childAt >= start - 5000 && childAt <= end + 300_000) {
      const distance = Math.abs(childAt - start);

      if (distance < bestDistance) {
        bestDistance = distance;
        best = candidate;
      }
    }
  }

  return best;
}

function correlateChildSubtrees(
  index: HierarchyIndex,
  state: CorrelationState,
) {
  for (const root of index.nodes) {
    for (const child of root.children) {
      const acc = matchChildThread(state, root, child);

      if (!acc) {
        continue;
      }

      trackNodeInThread(
        state,
        acc,
        child.id,
        child.updatedAt ?? child.createdAt,
      );
      addThreadEdge(acc, {
        source: root.id,
        target: child.id,
        label: "sub-agent",
        active: isLiveStatus(child.status),
        kind: "subagent",
      });
      acc.status = mergeStatus(acc.status, child.status);
      acc.updatedAt = maxTimestamp(acc.updatedAt, child.updatedAt);
      attachChildrenToThread(state, child, acc);
    }
  }
}

function finalizeThreads(
  state: CorrelationState,
  cutoff: number | null,
): V1SessionFlowThread[] {
  const filtered: V1SessionFlowThread[] = [];

  for (const acc of state.threads.values()) {
    const stamp = acc.updatedAt ?? acc.createdAt;

    if (
      cutoff !== null &&
      !isLiveStatus(acc.status) &&
      stamp !== null &&
      stamp < cutoff
    ) {
      continue;
    }

    filtered.push({
      id: acc.thread.id,
      transport: acc.thread.transport,
      channel: acc.thread.channel,
      rootId: acc.thread.rootId,
      title:
        nonEmpty(acc.title) ?? `${acc.thread.channel} · ${acc.thread.rootId}`,
      status: acc.status,
      summary: acc.summary,
      createdAt: acc.createdAt,
      updatedAt: acc.updatedAt,
      participantIds: [...acc.participants],
      edges: [...acc.edges.values()],
    });
  }

  filtered.sort(
    (a, b) =>
      (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0) ||
      a.id.localeCompare(b.id),
  );

  return filtered;
}

/**
 * Assemble a fleet's read-only Session Flow graph and correlated conversation
 * threads across officers, crew, dispatches, tasks, and recursive child sessions.
 */
export async function correlateSessionFlow(
  input: CorrelateSessionFlowInput,
): Promise<V1SessionFlow> {
  const cutoff = ageCutoff(input.age, input.now);
  const index = buildHierarchy(input.agents, input.crew);

  if (input.readChildren) {
    await expandHierarchyChildren(
      index,
      input.readChildren,
      cutoff,
      input.now,
      input.signal,
    );
  }

  const state: CorrelationState = {
    threads: new Map(),
    jobThreadByEvent: new Map(),
    jobThreadByInput: new Map(),
    captainInputThread: new Map(),
    nodeThreads: new Map(),
  };

  const dispatchTargets = new Set(
    input.dispatches.flatMap((dispatch) =>
      dispatch.targetBotKey && dispatch.targetEvent
        ? [`${dispatch.targetBotKey}:${dispatch.targetEvent}`]
        : [],
    ),
  );

  const dispatchJobs = correlateDirectJobs(
    index,
    state,
    input.jobs,
    dispatchTargets,
  );

  correlateDispatches(index, state, input.dispatches, dispatchJobs);
  correlateCrewTasks(index, state, input.crewTasks);
  correlateChildSubtrees(index, state);

  return {
    apiVersion: API_V1_VERSION,
    generatedAt: input.now,
    fleetName: input.fleetName,
    age: input.age,
    sessions: index.nodes,
    threads: finalizeThreads(state, cutoff),
  };
}
