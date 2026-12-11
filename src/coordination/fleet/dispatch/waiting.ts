import { Schema } from "effect";
import { dispatchRoutes } from "./routes";

const member = Schema.optional(
  Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["human", "agent"]),
    }),
  ),
);

const reference = Schema.optional(Schema.NullOr(Schema.String));

const decisionSchema = Schema.Struct({
  status: Schema.String,
  assignee: member,
  assigneeId: reference,
  primaryIssueId: reference,
  requiredApprover: member,
  hasChoices: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const decisionPage = Schema.decodeUnknownSync(
  Schema.Struct({
    items: Schema.Array(decisionSchema),
    nextCursor: reference,
  }),
);

function needsHumanAnswer(decision: typeof decisionSchema.Type) {
  // The API validates decision assignees as people. A primary issue identifies
  // An ordinary proposal routed for human response. Proposals with choices
  // Require a human answer, even when the API redacts approval details.
  return (
    decision.status === "proposed" &&
    (decision.assignee?.kind === "human" ||
      (decision.assignee?.kind === undefined &&
        typeof decision.assigneeId === "string") ||
      typeof decision.primaryIssueId === "string" ||
      decision.requiredApprover?.kind === "human" ||
      decision.hasChoices === true)
  );
}

export async function hasHumanDecision(
  issue: string,
  read: (route: string) => Promise<unknown>,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;

  do {
    const page = decisionPage(
      await read(dispatchRoutes.proposedDecisions(issue, cursor)),
    );

    if (page.items.some(needsHumanAnswer)) {
      return true;
    }

    cursor = page.nextCursor ?? undefined;

    if (cursor && seen.has(cursor)) {
      throw new Error("Proposed decision cursor repeated");
    }

    if (cursor) {
      seen.add(cursor);
    }
  } while (cursor);

  return false;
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
