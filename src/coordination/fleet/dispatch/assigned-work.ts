import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { type DispatchApi, DispatchApiError, type DispatchIssue } from "./api";
import type { AssignmentRequestState, DispatchLedger } from "./ledger";
import { type CaptainRef, isMarkerIssue } from "./protocol";

export interface AssignmentRequests {
  hasCapacity(captain: CaptainRef, signal: AbortSignal): Promise<boolean>;
  ask(
    captain: CaptainRef,
    issue: DispatchIssue,
    signal: AbortSignal,
  ): Promise<boolean | "skip" | "unconfirmed">;
}

export type AssignmentControl = {
  issue: string;
  account?: string;
  blocker: string | null;
};

export type AssignmentEscalation = { cycle: string; identifier: string };

function waiting(issue: DispatchIssue) {
  return (
    isMarkerIssue(issue.identifier) &&
    !issue.archived &&
    (issue.stateType === "backlog" || issue.stateType === "unstarted")
  );
}

const capacityChecksAtOnce = 4;
const maxAttempts = 3;
const noPickup = "No pickup after three requests. Blocker unknown.";

function newRequest(issue: string, assignee: string): AssignmentRequestState {
  return {
    issue,
    assignee,
    cycle: randomUUID(),
    attempts: 0,
    lastAt: null,
    blocker: null,
    commented: 0,
    escalated: 0,
  };
}

type AssignmentCaptain = CaptainRef & { available?: boolean };

type Candidate = { issue: DispatchIssue; priority: number };

export class AssignedWork {
  private running: Promise<void> | undefined;
  private cursor: string | undefined;
  private rosterKey: string | undefined;
  private candidates = new Map<string, Map<string, Candidate>>();
  private readonly waiting = new Map<string, string>();

  public constructor(
    private readonly options: {
      api: Pick<DispatchApi, "assignedIssues" | "issue" | "comment">;
      ledger: DispatchLedger;
      requests: AssignmentRequests;
      reminderMs: number;
      captainIntervalMs: number;
      offersEnabled: boolean;
      log: Logger;
      sameAccount?: (a: string, b: string) => boolean;
      escalate: (input: AssignmentEscalation) => boolean;
      now?: () => number;
    },
  ) {}

  public control(input: AssignmentControl) {
    this.options.ledger.queueAssignmentControl({
      ...input,
      account: input.account ?? "",
      receipt: randomUUID(),
    });
  }

  private async applyControls(
    captains: ReadonlyMap<string, CaptainRef>,
    signal: AbortSignal,
  ) {
    const { api, ledger, sameAccount = (a, b) => a === b } = this.options;

    for (const input of ledger.assignmentControls()) {
      signal.throwIfAborted();
      const issue = await api.issue(input.issue, signal);
      signal.throwIfAborted();

      const captain =
        issue?.assignee?.kind === "agent"
          ? captains.get(issue.assignee.userId)
          : undefined;

      ledger.consumeAssignmentControl(input, () => {
        if (
          !issue ||
          !captain ||
          !waiting(issue) ||
          (input.account && !sameAccount(input.account, captain.account))
        ) {
          return;
        }

        const state = ledger.assignmentRequest(issue.id, captain.userId);

        if (input.blocker === null) {
          if (state?.blocker) {
            ledger.saveAssignmentRequest(newRequest(issue.id, captain.userId));
          }
        } else if (!state?.blocker) {
          ledger.saveAssignmentRequest({
            ...(state ?? newRequest(issue.id, captain.userId)),
            blocker: `Captain ${captain.account} reported a blocker or could not take the work.\n\n${input.blocker}`,
          });
        }
      });
    }
  }

  private async escalate(
    state: AssignmentRequestState,
    issue: DispatchIssue,
    signal: AbortSignal,
  ) {
    const { api, ledger, escalate } = this.options;
    state.blocker ??= noPickup;
    ledger.saveAssignmentRequest(state);

    if (!state.commented) {
      const body = `${state.blocker}\n\nAssignment reminders are paused. The rear admiral can review the assignment, help resolve the blocker, or resume reminders.`;
      await api.comment(issue.id, body, signal);
      state.commented = 1;
      ledger.saveAssignmentRequest(state);
    }

    signal.throwIfAborted();

    if (escalate({ cycle: state.cycle, identifier: issue.identifier })) {
      state.escalated = 1;
      ledger.saveAssignmentRequest(state);
    }
  }

  public start(captains: readonly AssignmentCaptain[], signal: AbortSignal) {
    if (this.running || signal.aborted) {
      return;
    }

    this.running = this.poll(captains, signal)
      .catch((error: unknown) => {
        if (!signal.aborted) {
          this.options.log.warn(
            {
              status:
                error instanceof DispatchApiError ? error.status : undefined,
            },
            "Agent dispatch could not read assigned work",
          );
        }
      })
      .finally(() => {
        this.running = undefined;
      });
  }

  public async drain() {
    await this.running;
  }

  public async poll(
    captains: readonly AssignmentCaptain[],
    signal: AbortSignal,
  ) {
    const {
      api,
      ledger,
      reminderMs,
      captainIntervalMs,
      now = Date.now,
    } = this.options;

    const byId = new Map(captains.map((captain) => [captain.userId, captain]));
    const ids = [...byId.keys()].toSorted();
    const rosterKey = JSON.stringify(ids);

    if (rosterKey !== this.rosterKey) {
      this.rosterKey = rosterKey;
      this.cursor = undefined;
      this.candidates.clear();
      this.waiting.clear();
    }

    if (ids.length === 0) {
      return;
    }

    await this.applyControls(byId, signal);

    const page = await api
      .assignedIssues(ids, undefined, this.cursor, signal, {
        waitingOnly: true,
      })
      .catch((error: unknown) => {
        if (
          this.cursor &&
          error instanceof DispatchApiError &&
          error.status === 400
        ) {
          this.cursor = undefined;
          this.candidates.clear();
          this.waiting.clear();

          return api.assignedIssues(ids, undefined, undefined, signal, {
            waitingOnly: true,
          });
        }

        throw error;
      });

    this.cursor = page.next;

    for (const issue of page.items) {
      signal.throwIfAborted();

      const user =
        issue.assignee?.kind === "agent" ? issue.assignee.userId : undefined;

      const captain = user ? byId.get(user) : undefined;

      if (!captain || !waiting(issue)) {
        continue;
      }

      this.waiting.set(issue.id, captain.userId);
      const state = ledger.assignmentRequest(issue.id, captain.userId);

      const last = state
        ? (state.lastAt ?? undefined)
        : ledger.lastAssignmentRequest(issue.id, captain.userId);

      const recent = ledger.lastRequestForCaptain(captain.userId);
      const offer = ledger.tracked(issue.id);
      const due = last === undefined || now() - last >= reminderMs;

      const needsEscalation =
        state !== null &&
        !state.escalated &&
        (state.blocker !== null || (state.attempts >= maxAttempts && due));

      if (
        !needsEscalation &&
        (captain.available === false ||
          !due ||
          state?.blocker ||
          (recent !== undefined && now() - recent < captainIntervalMs) ||
          (this.options.offersEnabled &&
            offer?.state === "accepting" &&
            offer.offer?.captain === captain.userId))
      ) {
        continue;
      }

      const priority = last ?? Number.NEGATIVE_INFINITY;

      const queue =
        this.candidates.get(captain.userId) ?? new Map<string, Candidate>();

      queue.set(issue.id, { issue, priority });
      this.candidates.set(captain.userId, queue);
    }

    // A captain's first eligible request is chosen across the whole scan.
    // This prevents a fixed poll interval from stranding later pages.
    if (this.cursor) {
      return;
    }

    ledger.forgetFinishedAssignments(byId, this.waiting);
    this.waiting.clear();
    const candidates = this.candidates;
    this.candidates = new Map();
    const pending = candidates.entries();

    await Promise.all(
      Array.from(
        { length: Math.min(capacityChecksAtOnce, candidates.size) },
        async () => {
          for (const [userId, queue] of pending) {
            const captain = byId.get(userId);

            if (captain) {
              await this.request(captain, [...queue.values()], signal);
            }
          }
        },
      ),
    );
  }

  private async request(
    captain: CaptainRef,
    queue: Candidate[],
    signal: AbortSignal,
  ) {
    const { api, ledger, requests, log, now = Date.now } = this.options;

    try {
      signal.throwIfAborted();
      let capacity: boolean | undefined;
      let asked = false;
      queue.sort((a, b) => a.priority - b.priority);

      for (const { issue } of queue) {
        signal.throwIfAborted();
        const state = ledger.assignmentRequest(issue.id, captain.userId);

        if (state?.escalated) {
          continue;
        }

        const shouldEscalate =
          state !== null &&
          (state.blocker !== null || state.attempts >= maxAttempts);

        if (!shouldEscalate) {
          if (asked) {
            continue;
          }

          capacity ??= await requests.hasCapacity(captain, signal);

          if (!capacity) {
            continue;
          }
        }

        const current = await api
          .issue(issue.id, signal)
          .catch((error: unknown) => {
            signal.throwIfAborted();
            log.warn(
              {
                issue: issue.identifier,
                status:
                  error instanceof DispatchApiError ? error.status : undefined,
              },
              "Assignment request could not read this issue",
            );

            return null;
          });

        if (
          !current ||
          !waiting(current) ||
          current.assignee?.kind !== "agent" ||
          current.assignee.userId !== captain.userId
        ) {
          continue;
        }

        if (state && shouldEscalate) {
          await this.escalate(state, current, signal);
          continue;
        }

        const sent = await requests.ask(captain, current, signal);

        if (sent === "skip") {
          continue;
        }

        asked = true;

        if (sent === true || sent === "unconfirmed") {
          const sentAt = Math.floor(now());
          const next = state ?? newRequest(current.id, captain.userId);
          next.attempts++;
          next.lastAt = sentAt;
          ledger.saveAssignmentRequest(next);
          ledger.recordAssignmentRequest(
            current.id,
            captain.userId,
            current.identifier,
            sentAt,
          );

          if (sent === "unconfirmed") {
            log.warn(
              { issue: current.identifier, captain: captain.userId },
              "Assignment request was sent without an IRC receipt",
            );
          } else {
            log.info(
              { issue: current.identifier, captain: captain.userId },
              "Agent dispatch requested assigned work",
            );
          }
        }
      }
    } catch {
      if (!signal.aborted) {
        log.warn(
          { captain: captain.userId },
          "Assigned work request can be retried",
        );
      }
    }
  }
}
