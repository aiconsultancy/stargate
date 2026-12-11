import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import {
  type DispatchApi,
  DispatchApiError,
  type DispatchIssue,
  type SubspaceApi,
} from "./api";
import type {
  AssignmentRequestState,
  DispatchLedger,
  QueuedAssignmentControl,
} from "./ledger";
import { cursorOverlapMs } from "./polling";
import { type CaptainRef, isMarkerIssue } from "./protocol";
import { WaitRechecks, waitingOnPerson } from "./waiting";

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
    identifier: issue.identifier,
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

function matchesPause(
  state: AssignmentRequestState | null,
  control: QueuedAssignmentControl,
) {
  return (
    state?.cycle === control.cycle && !!state.blocker && state.active === 1
  );
}

type AssignmentCaptain = CaptainRef & { available?: boolean };

export class AssignedWork {
  private running: Promise<void> | undefined;
  private cursor: string | undefined;
  private scanStarted: string | undefined;
  private openDone = false;
  private readonly rechecks = new WaitRechecks();
  private rosterKey: string | undefined;
  private candidates = new Map<string, Map<string, DispatchIssue>>();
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
    const { ledger } = this.options;

    const pause =
      input.blocker === null && input.human
        ? ledger.currentAssignmentPause(input.issue)
        : undefined;

    if (
      input.blocker === null &&
      (!pause || (input.cycle && pause.cycle !== input.cycle))
    ) {
      return;
    }

    ledger.queueAssignmentControl({
      issue: pause?.issue ?? input.issue,
      assignee: pause?.assignee ?? null,
      account: input.account ?? "",
      blocker: input.blocker,
      cycle: pause?.cycle ?? null,
      receipt: randomUUID(),
      human: input.human ? 1 : 0,
    });
  }

  private async applyControl(
    input: QueuedAssignmentControl,
    captains: ReadonlyMap<string, CaptainRef>,
    signal: AbortSignal,
  ) {
    const { api, ledger, sameAccount = (a, b) => a === b } = this.options;
    const resume = input.blocker === null;

    const discard = () => {
      ledger.consumeAssignmentControl(input, () => {});
    };

    if (resume && (!input.human || !input.assignee || !input.cycle)) {
      discard();

      return;
    }

    const issue = await api
      .issue(input.issue, signal)
      .catch((error: unknown) => {
        if (
          error instanceof DispatchApiError &&
          [400, 403, 422].includes(error.status ?? 0)
        ) {
          return null;
        }

        throw error;
      });

    signal.throwIfAborted();

    const captain =
      issue?.assignee?.kind === "agent"
        ? captains.get(issue.assignee.userId)
        : undefined;

    if (
      !issue ||
      !captain ||
      !waiting(issue) ||
      (input.account && !sameAccount(input.account, captain.account)) ||
      (resume && input.assignee !== captain.userId)
    ) {
      discard();

      return;
    }

    const prior = ledger.assignmentRequest(issue.id, captain.userId);

    if (resume && !matchesPause(prior, input)) {
      discard();

      return;
    }

    const apiWaiting = await waitingOnPerson(api, issue, signal);
    const current = resume ? await api.issue(issue.id, signal) : issue;
    signal.throwIfAborted();

    if (
      !current ||
      !waiting(current) ||
      current.assignee?.kind !== "agent" ||
      current.assignee.userId !== captain.userId
    ) {
      discard();

      return;
    }

    const paused = apiWaiting || current.blocked === true;
    let blocked: AssignmentRequestState | undefined;
    ledger.consumeAssignmentControl(input, () => {
      const request = ledger.assignmentRequest(issue.id, captain.userId);

      if (resume && !matchesPause(request, input)) {
        return;
      }

      const state = this.observe(current, captain, request, paused);

      if (resume && state?.cycle === input.cycle) {
        ledger.saveAssignmentRequest({
          ...newRequest(current, captain.userId),
          apiWaiting: paused ? 1 : 0,
        });
      } else if (input.blocker !== null && !state?.blocker) {
        blocked = {
          ...(state ?? newRequest(current, captain.userId)),
          blocker: `Captain ${captain.account} reported a blocker or could not take the work.\n\n${input.blocker}`,
          apiWaiting: paused ? 1 : 0,
        };
        ledger.saveAssignmentRequest(blocked);
      }
    });

    if (blocked) {
      await this.escalate(blocked, current, signal);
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
      const body = `${state.blocker}\n\nAssignment reminders are paused. The rear admiral can help resolve the blocker. Requests resume when the issue's workflow state changes, a linked blocker or proposal clears, or a fleet operator sends \`Resume ${issue.identifier}\` in fleet command.\n\n${receipt}`;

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
    const { ledger } = this.options;
    const byId = new Map(captains.map((captain) => [captain.userId, captain]));
    const ids = [...byId.keys()].toSorted();
    const rosterKey = JSON.stringify(ids);

    if (rosterKey !== this.rosterKey) {
      this.rosterKey = rosterKey;
      this.resetScan();
    }

    if (ids.length === 0) {
      return;
    }

    const complete = await this.scan(ids, byId, signal);
    const candidates = complete ? this.candidates : undefined;

    if (complete) {
      ledger.updateAssignmentPresence(byId, this.waiting);
      this.resetScan();
    }

    await this.pollRechecks(byId, candidates, signal);

    if (!candidates) {
      return;
    }

    const held = new Set(
      ledger.assignmentControls().map(({ issue }) => issue.toUpperCase()),
    );

    const pending = candidates.entries();

    await Promise.all(
      Array.from(
        { length: Math.min(capacityChecksAtOnce, candidates.size) },
        async () => {
          for (const [userId, queue] of pending) {
            const captain = byId.get(userId);

            if (captain) {
              await this.request(
                captain,
                [...queue.values()].filter(
                  (issue) =>
                    !held.has(issue.identifier.toUpperCase()) &&
                    !held.has(issue.id.toUpperCase()),
                ),
                signal,
              );
            }
          }
        },
      ),
    );
  }

  private resetScan() {
    this.cursor = undefined;
    this.scanStarted = undefined;
    this.openDone = false;
    this.candidates = new Map();
    this.waiting.clear();
  }

  private async scan(
    ids: readonly string[],
    captains: ReadonlyMap<string, AssignmentCaptain>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { api, ledger, now = Date.now } = this.options;
    this.scanStarted ??= new Date(now()).toISOString();
    const started = this.openDone ? ledger.assignedScanStarted : undefined;

    // Overlap the previous scan's start, as the notice cursor does, so a
    // Clock ahead of the API cannot skip an issue closed just after it.
    const since =
      started === undefined
        ? undefined
        : new Date(Date.parse(started) - cursorOverlapMs).toISOString();

    const filter = this.openDone ? "closed" : "open";

    try {
      if (!this.openDone || since !== undefined) {
        const page = await api.assignedIssues(
          ids,
          since,
          this.cursor,
          signal,
          filter,
        );

        this.cursor = page.next;

        for (const issue of page.items) {
          signal.throwIfAborted();
          this.collect(issue, captains);
        }
      }

      if (this.cursor) {
        return false;
      }

      if (!this.openDone && ledger.assignedScanStarted !== undefined) {
        this.openDone = true;

        return await this.scan(ids, captains, signal);
      }

      ledger.markAssignedScanStarted(this.scanStarted);

      return true;
    } catch (error) {
      if (
        this.cursor &&
        error instanceof DispatchApiError &&
        error.status === 400
      ) {
        this.resetScan();
      }

      throw error;
    }
  }

  private collect(
    issue: DispatchIssue,
    captains: ReadonlyMap<string, CaptainRef>,
  ) {
    const previous = this.waiting.get(issue.id);

    if (previous !== undefined) {
      this.candidates.get(previous)?.delete(issue.id);
      this.waiting.delete(issue.id);
    }

    const captain =
      issue.assignee?.kind === "agent"
        ? captains.get(issue.assignee.userId)
        : undefined;

    if (!captain) {
      return;
    }

    const { ledger } = this.options;
    const state = ledger.assignmentRequest(issue.id, captain.userId);

    if (!waiting(issue)) {
      if (state && state.issueState !== issueState(issue)) {
        ledger.saveAssignmentRequest(newRequest(issue, captain.userId));
      }

      return;
    }

    this.observe(
      issue,
      captain,
      state,
      issue.blocked === true ? true : undefined,
    );
    this.waiting.set(issue.id, captain.userId);

    const queue =
      this.candidates.get(captain.userId) ?? new Map<string, DispatchIssue>();

    queue.set(issue.id, issue);
    this.candidates.set(captain.userId, queue);
  }

  private async pollRechecks(
    captains: ReadonlyMap<string, AssignmentCaptain>,
    candidates: ReadonlyMap<string, Map<string, DispatchIssue>> | undefined,
    signal: AbortSignal,
  ) {
    const { ledger, api } = this.options;
    const controls = ledger.assignmentControls();

    const jobs = controls.map((input) => ({
      key: `control:${String(input.sequence).padStart(16, "0")}:${input.receipt}`,
      issue: input.issue,
      run: () => this.applyControl(input, captains, signal),
    }));

    const pending = new Set(controls.map(({ issue }) => issue.toUpperCase()));

    for (const [userId, queue] of candidates ?? []) {
      const captain = captains.get(userId);

      if (!captain) {
        continue;
      }

      for (const issue of queue.values()) {
        const state = ledger.assignmentRequest(issue.id, userId);

        if (
          !state ||
          pending.has(issue.id.toUpperCase()) ||
          pending.has(issue.identifier.toUpperCase())
        ) {
          continue;
        }

        const handoffDue =
          state.blocker !== null
            ? !state.escalated || state.commented !== 1
            : !issue.blocked &&
              state.apiWaiting !== 1 &&
              state.attempts >= maxAttempts &&
              this.due(state.lastAt ?? undefined);

        const waitingForUpdate =
          !issue.blocked && (state.apiWaiting === 1 || state.blocker !== null);

        if (!handoffDue && !waitingForUpdate) {
          continue;
        }

        jobs.push({
          key: `wait:${JSON.stringify([issue.id, userId])}`,
          issue: issue.identifier,
          run: async () => {
            if (handoffDue) {
              const latest = await this.readCandidate(issue, captain, signal);

              if (
                latest?.state &&
                (latest.state.blocker !== null ||
                  (!latest.paused && latest.state.attempts >= maxAttempts))
              ) {
                await this.escalate(latest.state, latest.current, signal);
              }

              return;
            }

            const paused = await waitingOnPerson(api, issue, signal);
            signal.throwIfAborted();
            this.observe(issue, captain, state, paused);
          },
        });
      }
    }

    const selected = new Set(this.rechecks.take(jobs, ({ key }) => key));

    for (const job of jobs) {
      if (!selected.has(job)) {
        continue;
      }

      signal.throwIfAborted();

      try {
        await job.run();
      } catch (error) {
        this.retry(job.issue, error, signal);
      }
    }
  }

  private retry(issue: string, error: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    this.options.log.warn(
      {
        issue,
        status: error instanceof DispatchApiError ? error.status : undefined,
      },
      "Assigned work can be retried",
    );
  }

  private due(last: number | undefined) {
    const { reminderMs, now = Date.now } = this.options;

    return last === undefined || now() - last >= reminderMs;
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
    apiWaiting: boolean | undefined,
  ) {
    if (!state && !apiWaiting) {
      return null;
    }

    const key = issueState(issue);

    const changed =
      typeof state?.issueState === "string" && state.issueState !== key;

    const paused =
      apiWaiting === undefined
        ? changed
          ? null
          : (state?.apiWaiting ?? null)
        : Number(apiWaiting);

    if (
      state?.issueState === key &&
      state.identifier === issue.identifier &&
      state.apiWaiting === paused &&
      state.active
    ) {
      return state;
    }

    const waitEnded = state?.apiWaiting === 1 && apiWaiting === false;

    const next = {
      ...(changed || waitEnded || !state
        ? newRequest(issue, captain.userId)
        : state),
      identifier: issue.identifier,
      issueState: key,
      apiWaiting: paused,
      active: 1,
    };

    this.options.ledger.saveAssignmentRequest(next);

    return next;
  }

  private canAsk(captain: AssignmentCaptain) {
    const { ledger, captainIntervalMs, now = Date.now } = this.options;
    const recent = ledger.lastRequestForCaptain(captain.userId);

    return (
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
    signal.throwIfAborted();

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
    queue: DispatchIssue[],
    signal: AbortSignal,
  ) {
    const { ledger, requests, offersEnabled } = this.options;

    if (!this.canAsk(captain)) {
      return;
    }

    const eligible = [];

    for (const issue of queue) {
      const state = ledger.assignmentRequest(issue.id, captain.userId);
      const last = this.lastRequest(issue, captain, state);

      if (
        !state?.blocker &&
        state?.apiWaiting !== 1 &&
        !issue.blocked &&
        (state?.attempts ?? 0) < maxAttempts &&
        this.due(last) &&
        !ledger.confirmingAssignmentOffer(
          offersEnabled,
          issue.id,
          captain.userId,
        )
      ) {
        eligible.push({ issue, priority: last ?? Number.NEGATIVE_INFINITY });
      }
    }

    if (eligible.length === 0) {
      return;
    }

    try {
      if (!(await requests.hasCapacity(captain, signal))) {
        return;
      }
    } catch (error) {
      this.retry(
        eligible[0]?.issue.identifier ?? captain.userId,
        error,
        signal,
      );

      return;
    }

    for (const { issue } of eligible.toSorted(
      (a, b) => a.priority - b.priority,
    )) {
      signal.throwIfAborted();

      try {
        // A capacity probe can wait for IRC. Read the current wait and assignee before sending.
        const latest = await this.readCandidate(issue, captain, signal);

        if (
          latest &&
          !latest.paused &&
          !latest.state?.blocker &&
          !ledger.confirmingAssignmentOffer(
            offersEnabled,
            issue.id,
            captain.userId,
          ) &&
          (await this.send(captain, latest.current, latest.state, signal))
        ) {
          return;
        }
      } catch (error) {
        this.retry(issue.identifier, error, signal);
      }
    }
  }
}
