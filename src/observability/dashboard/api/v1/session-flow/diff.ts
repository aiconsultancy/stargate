import type { HistoryFileDiff } from "../../../../../shared/session-history";
import { API_V1_VERSION } from "../types";
import type { V1SessionDiff, V1SessionDiffFile } from "./types";

const DIFF_STATUS_LABELS: Record<HistoryFileDiff["status"], string> = {
  added: "Added",
  deleted: "Deleted",
  modified: "Modified",
};

function summarizeDiffFile(file: HistoryFileDiff): string {
  return `${DIFF_STATUS_LABELS[file.status]} · +${file.additions} -${file.deletions}`;
}

export function projectSessionDiff(input: {
  sessionId: string;
  agentId: string;
  supported: boolean;
  files: readonly HistoryFileDiff[];
  totalFiles: number;
  truncated?: true;
}): V1SessionDiff {
  let additions = 0;
  let deletions = 0;

  const files: V1SessionDiffFile[] = input.files.map((file) => {
    additions += file.additions;
    deletions += file.deletions;

    return {
      path: file.path,
      status: file.status,
      summary: summarizeDiffFile(file),
      additions: file.additions,
      deletions: file.deletions,
      patch: file.patch,
      ...(file.truncated && { truncated: true as const }),
    };
  });

  return {
    apiVersion: API_V1_VERSION,
    sessionId: input.sessionId,
    agentId: input.agentId,
    supported: input.supported,
    totalFiles: input.totalFiles,
    additions,
    deletions,
    ...(input.truncated && { truncated: true as const }),
    files,
  };
}
