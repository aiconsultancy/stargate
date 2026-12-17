import {
  HISTORY_PAGE,
  type HistoryEntry,
  type HistoryEntryPage,
  type HistoryPart,
} from "../../../../../shared/session-history";
import { API_V1_VERSION, type V1Backend } from "../types";
import { parseSourceLineThread } from "./correlate";
import type {
  V1SessionFlowStatus,
  V1SessionTranscript,
  V1SessionTranscriptDetail,
  V1SessionTranscriptItem,
  V1SessionTranscriptTurn,
} from "./types";

const ALLOWED_TRANSCRIPT_PARAMS = new Set(["cursor", "limit", "detail"]);

export type TranscriptQuery = {
  cursor?: string;
  limit: number;
  detail: V1SessionTranscriptDetail;
};

/** Strictly validate transcript query parameters; undefined means 400. */
export function parseTranscriptQuery(
  query: URLSearchParams,
): TranscriptQuery | undefined {
  const seen = new Map<string, string>();

  for (const [key, value] of query) {
    if (!ALLOWED_TRANSCRIPT_PARAMS.has(key) || seen.has(key)) {
      return;
    }

    seen.set(key, value);
  }

  const rawDetail = seen.get("detail") ?? "full";

  if (rawDetail !== "summary" && rawDetail !== "full") {
    return;
  }

  const rawLimit = seen.get("limit");
  let limit = 30;

  if (rawLimit !== undefined) {
    if (!/^\d+$/.test(rawLimit)) {
      return;
    }

    limit = Number(rawLimit);

    if (!Number.isSafeInteger(limit) || limit < 1 || limit > HISTORY_PAGE) {
      return;
    }
  }

  const cursor = seen.get("cursor");

  if (cursor !== undefined && (cursor.length === 0 || cursor.length > 4096)) {
    return;
  }

  return {
    limit,
    detail: rawDetail,
    ...(cursor !== undefined && { cursor }),
  };
}

function extractPromptAuthor(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";

  if (!firstLine.startsWith("s=")) {
    return "user";
  }

  for (const part of firstLine.split(";")) {
    if (!part.startsWith("u=")) {
      continue;
    }

    try {
      const decoded = decodeURIComponent(part.slice(2)).trim();

      if (decoded) {
        return decoded.slice(0, 80);
      }
    } catch {
      return "user";
    }
  }

  return "user";
}

function mapToolStatus(
  status: Extract<HistoryPart, { type: "tool" }>["status"],
): V1SessionFlowStatus {
  switch (status) {
    case "pending":
      return "queued";
    case "running":
      return "streaming";
    case "error":
      return "failed";
    default:
      return "completed";
  }
}

function summarizeToolInput(name: string, input: string | undefined): string {
  if (!input) {
    return name;
  }

  try {
    const parsed: unknown = JSON.parse(input);

    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;

      for (const key of [
        "filePath",
        "path",
        "command",
        "pattern",
        "query",
        "url",
        "description",
      ]) {
        const value = record[key];

        if (typeof value === "string" && value.trim().length > 0) {
          return `${name} · ${value.trim().slice(0, 120)}`;
        }
      }
    }
  } catch {
    const firstLine = input.split(/\r?\n/, 1)[0]?.trim();

    if (firstLine) {
      return `${name} · ${firstLine.slice(0, 120)}`;
    }
  }

  return name;
}

function projectPart(
  role: HistoryEntry["role"],
  part: HistoryPart,
): V1SessionTranscriptItem {
  switch (part.type) {
    case "text":
      if (role === "user") {
        return {
          kind: "prompt",
          author: extractPromptAuthor(part.text),
          text: part.text,
          ...(part.truncated && { truncated: true as const }),
        };
      }

      return {
        kind: "reply",
        text: part.text,
        ...(part.truncated && { truncated: true as const }),
      };

    case "reasoning":
      return {
        kind: "reasoning",
        text: part.text ?? "",
        ...(part.truncated && { truncated: true as const }),
      };

    case "tool":
      return {
        kind: "tool",
        name: part.name,
        summary: summarizeToolInput(part.name, part.input),
        status: mapToolStatus(part.status),
        input: part.input ?? "",
        output: part.output ?? "",
        ...(part.sessionID && { childSessionId: part.sessionID }),
        ...(part.truncated && { truncated: true as const }),
      };

    case "notice":
      return {
        kind: "notice",
        label: part.label,
      };
  }
}

function entryThreadId(entry: HistoryEntry): string | null {
  if (entry.role !== "user") {
    return null;
  }

  for (const part of entry.parts) {
    if (part.type === "text") {
      const parsed = parseSourceLineThread(part.text);

      if (parsed) {
        return parsed.id;
      }
    }
  }

  return null;
}

/** Group durable `SessionHistory` entries into Session Flow transcript turns. */
export function projectTranscript(input: {
  sessionId: string;
  agentId: string;
  member: string | null;
  backend: V1Backend;
  detail: V1SessionTranscriptDetail;
  diffsSupported: boolean;
  page: HistoryEntryPage;
}): V1SessionTranscript {
  const turns: V1SessionTranscriptTurn[] = [];
  let current: V1SessionTranscriptTurn | undefined;

  for (const entry of input.page.entries) {
    const projected = entry.parts.map((part) => projectPart(entry.role, part));

    if (entry.role === "user" || !current) {
      current = {
        id: entry.id,
        createdAt: entry.createdAt ?? null,
        model: entry.model ?? null,
        status: "completed",
        threadId: entryThreadId(entry),
        items: projected,
        ...(entry.omittedParts !== undefined && {
          omittedParts: entry.omittedParts,
        }),
      };
      turns.push(current);
      continue;
    }

    current.items.push(...projected);

    if (entry.model && !current.model) {
      current.model = entry.model;
    }

    if (entry.omittedParts !== undefined) {
      current.omittedParts = (current.omittedParts ?? 0) + entry.omittedParts;
    }

    if (
      projected.some(
        (item) => item.kind === "tool" && item.status === "streaming",
      )
    ) {
      current.status = "streaming";
    } else if (
      projected.some(
        (item) => item.kind === "tool" && item.status === "failed",
      ) &&
      current.status !== "streaming"
    ) {
      current.status = "failed";
    }
  }

  return {
    apiVersion: API_V1_VERSION,
    sessionId: input.sessionId,
    agentId: input.agentId,
    member: input.member,
    backend: input.backend,
    detail: input.detail,
    diffsSupported: input.diffsSupported,
    turns,
    ...(input.page.cursor !== undefined && { nextCursor: input.page.cursor }),
  };
}
