import { Schema } from "effect";
import { dispatchRoutes } from "./routes";

const member = Schema.optional(
  Schema.NullOr(
    Schema.Struct({
      kind: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

const reference = Schema.optional(Schema.NullOr(Schema.String));

const decisionSchema = Schema.Struct({
  status: reference,
  assignee: member,
  requiredApprover: member,
});

const decisionPage = Schema.decodeUnknownSync(
  Schema.Struct({
    items: Schema.Array(decisionSchema),
    nextCursor: reference,
  }),
);

function needsHumanAnswer(decision: typeof decisionSchema.Type) {
  // The issue query establishes the link, even when response fields are absent.
  return (
    (decision.status === undefined ||
      decision.status === null ||
      decision.status === "proposed") &&
    decision.assignee?.kind !== "agent" &&
    decision.requiredApprover?.kind !== "agent"
  );
}

export async function hasHumanDecision(
  issue: string,
  read: (route: string) => Promise<unknown>,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;

  for (let count = 0; count < 5; count++) {
    const page = decisionPage(
      await read(dispatchRoutes.proposedDecisions(issue, cursor)),
    );

    if (page.items.some(needsHumanAnswer)) {
      return true;
    }

    cursor = page.nextCursor ?? undefined;

    if (!cursor) {
      return false;
    }

    if (seen.has(cursor)) {
      throw new Error("Proposed decision cursor repeated");
    }

    seen.add(cursor);
  }

  throw new Error("Proposed decision listing exceeded its page bound");
}

/** Both assignment modes rotate through pending rechecks with the same limit. */
export class WaitRechecks {
  private after = "";

  public take<T>(rows: readonly T[], key: (row: T) => string) {
    const ordered = rows
      .map((row) => ({ row, key: key(row) }))
      .toSorted((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)));

    const later = ordered.findIndex(({ key }) => key > this.after);
    const start = Math.max(0, later);
    const selected = ordered.slice(start, start + 20);
    selected.push(...ordered.slice(0, Math.min(start, 20 - selected.length)));
    this.after = selected.at(-1)?.key ?? this.after;

    return selected.map(({ row }) => row);
  }
}

export async function waitingOnPerson(
  api: {
    hasHumanDecision?: (issue: string, signal: AbortSignal) => Promise<boolean>;
  },
  issue: { id: string; blocked?: boolean },
  signal: AbortSignal,
) {
  // Subspace computes blocked from its open inbound blocking relations.
  return (
    issue.blocked === true ||
    (await api.hasHumanDecision?.(issue.id, signal)) === true
  );
}

/**
 * Whether an issue waits on a person, or "unknown" when the read fails, so a
 * caller can hold just that issue for this poll and let others proceed.
 */
export async function waitState(
  api: Parameters<typeof waitingOnPerson>[0],
  issue: Parameters<typeof waitingOnPerson>[1],
  signal: AbortSignal,
  onError: (error: unknown) => void,
): Promise<"waiting" | "clear" | "unknown"> {
  try {
    return (await waitingOnPerson(api, issue, signal)) ? "waiting" : "clear";
  } catch (error) {
    signal.throwIfAborted();
    onError(error);

    return "unknown";
  }
}
