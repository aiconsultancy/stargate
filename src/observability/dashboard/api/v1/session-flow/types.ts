import type { API_V1_VERSION, V1Backend, V1Transport } from "../types";

export type V1SessionFlowAge = "1h" | "6h" | "24h" | "7d" | "all";

export type V1SessionFlowRole =
  | "rear_admiral"
  | "captain"
  | "crew"
  | "subagent"
  | "subsession";

export type V1SessionFlowStatus =
  | "streaming"
  | "active"
  | "queued"
  | "completed"
  | "idle"
  | "failed";

export type V1SessionFlowNode = {
  id: string;
  sessionId: string | null;
  agentId: string;
  member: string | null;
  name: string;
  shipName: string | null;
  role: V1SessionFlowRole;
  parentId: string | null;
  parentSessionId: string | null;
  depth: number;
  backend: V1Backend;
  model: string | null;
  status: V1SessionFlowStatus;
  summary: string;
  createdAt: number | null;
  updatedAt: number | null;
  diffsSupported: boolean;
  streamSupported: boolean;
  children: V1SessionFlowNode[];
};

export type V1SessionFlowEdgeKind =
  | "dispatch"
  | "task"
  | "subagent"
  | "subsession"
  | "hierarchy";

export type V1SessionFlowEdge = {
  id: string;
  source: string;
  target: string;
  label: string;
  active: boolean;
  threadId: string;
  kind: V1SessionFlowEdgeKind;
};

export type V1SessionFlowThread = {
  id: string;
  transport: V1Transport;
  channel: string;
  rootId: string;
  title: string;
  status: V1SessionFlowStatus;
  summary: string;
  createdAt: number | null;
  updatedAt: number | null;
  participantIds: string[];
  edges: V1SessionFlowEdge[];
};

export type V1SessionFlow = {
  apiVersion: typeof API_V1_VERSION;
  generatedAt: number;
  fleetName: string;
  age: V1SessionFlowAge;
  sessions: V1SessionFlowNode[];
  threads: V1SessionFlowThread[];
};

export type V1SessionTranscriptDetail = "summary" | "full";

export type V1SessionTranscriptItem =
  | {
      kind: "prompt";
      author: string;
      text: string;
      truncated?: true;
    }
  | {
      kind: "reasoning";
      text: string;
      truncated?: true;
    }
  | {
      kind: "tool";
      name: string;
      summary: string;
      status: V1SessionFlowStatus;
      input: string;
      output: string;
      childSessionId?: string;
      truncated?: true;
    }
  | {
      kind: "notice";
      label: string;
    }
  | {
      kind: "reply";
      text: string;
      truncated?: true;
    };

export type V1SessionTranscriptTurn = {
  id: string;
  createdAt: number | null;
  model: string | null;
  status: V1SessionFlowStatus;
  threadId: string | null;
  items: V1SessionTranscriptItem[];
  omittedParts?: number;
};

export type V1SessionTranscript = {
  apiVersion: typeof API_V1_VERSION;
  sessionId: string;
  agentId: string;
  member: string | null;
  backend: V1Backend;
  detail: V1SessionTranscriptDetail;
  diffsSupported: boolean;
  turns: V1SessionTranscriptTurn[];
  nextCursor?: string;
};

export type V1SessionDiffFile = {
  path: string;
  status: "added" | "modified" | "deleted";
  summary: string;
  additions: number;
  deletions: number;
  patch: string;
  truncated?: true;
};

export type V1SessionDiff = {
  apiVersion: typeof API_V1_VERSION;
  sessionId: string;
  agentId: string;
  supported: boolean;
  totalFiles: number;
  additions: number;
  deletions: number;
  truncated?: true;
  files: V1SessionDiffFile[];
};

/** Narrow agent input consumed by the Session Flow correlator. */
export type SessionFlowAgentInput = {
  id: string;
  botKey: string;
  name: string;
  shipName: string | null;
  role: "rear_admiral" | "captain";
  transport: V1Transport;
  backend: V1Backend;
  model: string | null;
  sessionId: string | null;
  status: V1SessionFlowStatus;
  summary: string;
  createdAt: number | null;
  updatedAt: number | null;
  streamSupported: boolean;
};

/** Narrow crew member input consumed by the Session Flow correlator. */
export type SessionFlowCrewMemberInput = {
  agentId: string;
  shipName: string;
  member: string;
  name: string;
  backend: "opencode" | "pi-durable";
  model: string | null;
  sessionId: string | null;
  status: V1SessionFlowStatus;
  summary: string;
  createdAt: number | null;
  updatedAt: number | null;
  streamSupported: boolean;
};

/** Narrow crew task lineage input (projected from `CrewTurnsTask`). */
export type SessionFlowCrewTaskInput = {
  agentId: string;
  taskID: string;
  member: string;
  project: string | null;
  workerSessionID: string;
  originCaptainID: string;
  originInputID?: string | null;
  status: string;
  inputIDs: readonly string[];
};

/** Narrow job input (projected from `FlowJobRecord`). */
export type SessionFlowJobInput = {
  id: number;
  eventId: string;
  botKey: string;
  agentId: string;
  transport: V1Transport;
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

/** Narrow fleet dispatch lineage input (projected from `FleetDispatchRecord`). */
export type SessionFlowDispatchInput = {
  dispatchID: string;
  ownerSessionID: string;
  origin: {
    botKey: string;
    eventId: string;
    sessionID: string;
    inputID: string;
  };
  target: {
    id: string;
    account: string;
    channel: string;
    sessionID: string;
  };
  sourceReference: string;
  senderAccount: string;
  targetBotKey: string | null;
  targetEvent: string | null;
  targetAccount: string | null;
  targetInput: string | null;
  outcome: "completed" | "uncertain" | null;
  receivedAt: number | null;
};

/** Narrow child session metadata from `SessionHistory.children`. */
export type SessionFlowChildSession = {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: string;
  createdAt?: number;
  updatedAt?: number;
  active?: boolean;
};

export type SessionFlowChildReader = (
  agentId: string,
  parentID: string,
  updatedSince: number | undefined,
  signal: AbortSignal,
) => Promise<readonly SessionFlowChildSession[]>;
