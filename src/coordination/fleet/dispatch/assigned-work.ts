import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import {
  type DispatchApi,
  DispatchApiError,
  type DispatchIssue,
  type SubspaceApi,
} from "./api";
import type { AssignmentRequestState, DispatchLedger } from "./ledger";
import { type CaptainRef, isMarkerIssue } from "./protocol";
import { waitingOnPerson } from "./waiting";

export interface AssignmentRequests {
  hasCapacity(captain: CaptainRef, signal: AbortSignal): Promise<boolean>;
  ask(
    captain: CaptainRef,
    issue: DispatchIssue,
    signal: AbortSignal,
    reserve: () => void,
  ): Promise<boolean | "skip" | "unconfirmed">;
}

export type AssignmentControl = {
  issue: string;
  account?: string;
  blocker: string | null;
  cycle?: string;
  human?: boolean;
};

export type AssignmentEscalation = {
  cycle: string;
  identifier: string;
  assignee: string;
  commented: boolean;
};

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

function newRequest(
  issue: DispatchIssue,
  assignee: string,
): AssignmentRequestState {
  return {
    issue: issue.id,
    assignee,
    cycle: randomUUID(),
    attempts: 0,
    lastAt: null,
    blocker: null,
    commented: 0,
    escalated: 0,
    issueState: issueState(issue),
    apiWaiting: null,
    active: 1,
  };
}

function issueState(issue: DispatchIssue) {
  return JSON.stringify([issue.stateType, issue.stateId, issue.archived]);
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
      api: Pick<DispatchApi, "assignedIssues" | "issue" | "comment"> &
        Partial<Pick<DispatchApi, "hasHumanDecision">> &
        Partial<Pick<SubspaceApi, "hasComment">>;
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
    if (input.blocker === null && !input.human) {
      return;
    }

    this.options.ledger.queueAssignmentControl({
      ...input,
      account: input.account ?? "",
      cycle: input.cycle ?? null,
      receipt: randomUUID(),
      human: input.human ? 1 : 0,
    });
  }

  private async applyControls(
    captains: ReadonlyMap<string, CaptainRef>,
    signal: AbortSignal,
  ) {
    const { api, ledger, sameAccount = (a, b) => a === b } = this.options;

    for (const input of ledger.assignmentControls()) {
      signal.throwIfAborted();

      if (input.blocker === null && !input.human) {
        ledger.consumeAssignmentControl(input, () => {});
        continue;
      }

      const issue = await api
        .issue(input.issue, signal)
        .catch((error: unknown) => {
          signal.throwIfAborted();

          const status =
            error instanceof DispatchApiError ? error.status : undefined;

          this.options.log.warn(
            { issue: input.issue, status },
            "Could not read the issue for an assignment reply",
          );

          // Drop invalid or inaccessible issue references. Keep transient failures queued.
          return status === 400 || status === 403 || status === 422
            ? undefined
            : null;
        });

      signal.throwIfAborted();

      if (issue === null) {
        continue;
      }

      const captain =
        issue?.assignee?.kind === "agent"
          ? captains.get(issue.assignee.userId)
          : undefined;

      if (
        !issue ||
        !captain ||
        !waiting(issue) ||
        (input.account && !sameAccount(input.account, captain.account))
      ) {
        ledger.consumeAssignmentControl(input, () => {});
        continue;
      }

      const paused = await waitingOnPerson(api, issue, signal);

      ledger.consumeAssignmentControl(input, () => {
        const state = this.observe(
          issue,
          captain,
          ledger.assignmentRequest(issue.id, captain.userId),
          paused,
        );

        if (input.blocker === null) {
          if (
            state?.blocker &&
            (input.cycle === null || input.cycle === state.cycle)
          ) {
            ledger.saveAssignmentRequest({
              ...newRequest(issue, captain.userId),
              apiWaiting: paused ? 1 : 0,
            });
          }
        } else if (!state?.blocker) {
          ledger.saveAssignmentRequest({
            ...(state ?? newRequest(issue, captain.userId)),
            blocker: `Captain ${captain.account} reported a blocker or could not take the work.\n\n${input.blocker}`,
            apiWaiting: paused ? 1 : 0,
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

    if (state.commented !== 1) {
      const receipt = `<!-- assignment-escalation:${state.cycle} -->`;
      const body = `${state.blocker}\n\nAssignment reminders are paused. The rear admiral can help resolve the blocker. Requests resume when the issue changes or a fleet operator resumes them.\n\n${receipt}`;

      try {
        const recorded =
          state.commented === -1 &&
          (await api.hasComment?.(issue.id, receipt, signal));

        if (!recorded) {
          state.commented = -1;
          ledger.saveAssignmentRequest(state);
          await api.comment(issue.id, body, signal);
        }

        state.commented = 1;
        ledger.saveAssignmentRequest(state);
      } catch (error) {
        signal.throwIfAborted();
        this.options.log.warn(
          {
            issue: issue.identifier,
            status:
              error instanceof DispatchApiError ? error.status : undefined,
          },
          "Assignment escalation could not record the issue comment",
        );
      }
    }

    signal.throwIfAborted();

    if (
      !state.escalated &&
      escalate({
        cycle: state.cycle,
        identifier: issue.identifier,
        assignee: state.assignee,
        commented: state.commented === 1,
      })
    ) {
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
    const { api, ledger } = this.options;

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
      .assignedIssues(ids, undefined, this.cursor, signal)
      .catch((error: unknown) => {
        if (
          this.cursor &&
          error instanceof DispatchApiError &&
          error.status === 400
        ) {
          this.cursor = undefined;
          this.candidates.clear();
          this.waiting.clear();

          return api.assignedIssues(ids, undefined, undefined, signal);
        }

        throw error;
      });

    this.cursor = page.next;

    for (const issue of page.items) {
      signal.throwIfAborted();

      const user =
        issue.assignee?.kind === "agent" ? issue.assignee.userId : undefined;

      const captain = user ? byId.get(user) : undefined;

      if (!captain) {
        continue;
      }

      const state = ledger.assignmentRequest(issue.id, captain.userId);

      if (!waiting(issue)) {
        if (state && state.issueState !== issueState(issue)) {
          ledger.saveAssignmentRequest(newRequest(issue, captain.userId));
        }

        continue;
      }

      this.waiting.set(issue.id, captain.userId);

      const priority =
        this.lastRequest(issue, captain, state) ?? Number.NEGATIVE_INFINITY;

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

    ledger.updateAssignmentPresence(byId, this.waiting);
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

  private lastRequest(
    issue: DispatchIssue,
    captain: CaptainRef,
    state: AssignmentRequestState | null,
  ) {
    return state
      ? (state.lastAt ?? undefined)
      : this.options.ledger.lastAssignmentRequest(issue.id, captain.userId);
  }

  private observe(
    issue: DispatchIssue,
    captain: CaptainRef,
    state: AssignmentRequestState | null,
    apiWaiting: boolean,
  ) {
    if (!state && !apiWaiting) {
      return null;
    }

    const key = issueState(issue);
    const paused = apiWaiting ? 1 : 0;

    if (
      state?.issueState === key &&
      state.apiWaiting === paused &&
      state.active
    ) {
      return state;
    }

    const changed =
      typeof state?.issueState === "string" && state.issueState !== key;

    const waitEnded = state?.apiWaiting === 1 && !apiWaiting;

    const next = {
      ...(changed || waitEnded || !state
        ? newRequest(issue, captain.userId)
        : state),
      issueState: key,
      apiWaiting: paused,
      active: 1,
    };

    this.options.ledger.saveAssignmentRequest(next);

    return next;
  }

  private canAsk(captain: AssignmentCaptain, asked: boolean) {
    const { ledger, captainIntervalMs, now = Date.now } = this.options;
    const recent = ledger.lastRequestForCaptain(captain.userId);

    return (
      !asked &&
      captain.available !== false &&
      (recent === undefined || now() - recent >= captainIntervalMs)
    );
  }

  private async readCandidate(
    issue: DispatchIssue,
    captain: CaptainRef,
    signal: AbortSignal,
  ) {
    const { api, ledger } = this.options;
    const current = await api.issue(issue.id, signal);

    if (
      !current ||
      !waiting(current) ||
      current.assignee?.kind !== "agent" ||
      current.assignee.userId !== captain.userId
    ) {
      return;
    }

    const paused = await waitingOnPerson(api, current, signal);

    const state = this.observe(
      current,
      captain,
      ledger.assignmentRequest(current.id, captain.userId),
      paused,
    );

    return { current, state, paused };
  }

  private async send(
    captain: CaptainRef,
    issue: DispatchIssue,
    state: AssignmentRequestState | null,
    signal: AbortSignal,
  ) {
    const { ledger, requests, log, now = Date.now } = this.options;
    const next = state ?? newRequest(issue, captain.userId);

    if (!state && this.lastRequest(issue, captain, state) !== undefined) {
      next.attempts = 1;
    }

    let reserved = false;

    const reserve = () => {
      if (!reserved) {
        ledger.recordAssignmentAttempt(next, issue.identifier, now());
        reserved = true;
      }
    };

    const sent = await requests.ask(captain, issue, signal, reserve);

    if (sent === true || sent === "unconfirmed") {
      reserve();
      log.info(
        {
          issue: issue.identifier,
          captain: captain.userId,
          confirmed: sent === true,
        },
        "Agent dispatch requested assigned work",
      );
    }

    return sent !== "skip";
  }

  private async request(
    captain: AssignmentCaptain,
    queue: Candidate[],
    signal: AbortSignal,
  ) {
    const { ledger, requests, log, reminderMs, now = Date.now } = this.options;
    let capacity: boolean | undefined;
    let asked = false;

    queue.sort((a, b) => a.priority - b.priority);

    for (const { issue } of queue) {
      signal.throwIfAborted();

      try {
        const prior = ledger.assignmentRequest(issue.id, captain.userId);
        const offered = ledger.tracked(issue.id);

        const confirmingOffer =
          this.options.offersEnabled &&
          offered?.state === "accepting" &&
          offered.offer?.captain === captain.userId;

        const canAsk =
          !confirmingOffer && capacity !== false && this.canAsk(captain, asked);

        if (!prior && !canAsk) {
          continue;
        }

        const candidate = await this.readCandidate(issue, captain, signal);

        if (!candidate) {
          continue;
        }

        const { current, state, paused } = candidate;
        const last = this.lastRequest(current, captain, state);
        const due = last === undefined || now() - last >= reminderMs;

        if (
          state &&
          (state.blocker !== null ||
            (!paused && due && state.attempts >= maxAttempts))
        ) {
          if (!state.escalated || state.commented !== 1) {
            await this.escalate(state, current, signal);
          }

          continue;
        }

        if (paused || !due || !canAsk) {
          continue;
        }

        if (capacity === true) {
          asked = await this.send(captain, current, state, signal);
          continue;
        }

        capacity = await requests.hasCapacity(captain, signal);

        // A capacity probe can wait for IRC. Verify the issue again before sending.
        const latest = capacity
          ? await this.readCandidate(current, captain, signal)
          : undefined;

        if (latest && !latest.paused) {
          asked = await this.send(
            captain,
            latest.current,
            latest.state,
            signal,
          );
        }
      } catch (error) {
        signal.throwIfAborted();
        log.warn(
          {
            issue: issue.identifier,
            status:
              error instanceof DispatchApiError ? error.status : undefined,
          },
          "Assigned work request can be retried",
        );
      }
    }
  }
}
