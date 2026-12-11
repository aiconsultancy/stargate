import type { Logger } from "pino";
import { type DispatchApi, DispatchApiError, type DispatchIssue } from "./api";
import type { DispatchLedger } from "./ledger";
import type { CaptainRef } from "./protocol";
import { closedAssignmentStates } from "./routes";
import { WaitRechecks, waitingOnPerson } from "./waiting";

type NoticeCaptain = CaptainRef & { reachable: boolean };

export class AssignmentNotices {
  private readonly rechecks = new WaitRechecks();
  private readonly warned = new Set<string>();

  public constructor(
    private readonly api: Pick<DispatchApi, "issue" | "hasHumanDecision">,
    private readonly ledger: DispatchLedger,
    private readonly log: Logger,
    private readonly offersEnabled: boolean,
    private readonly now: () => number,
    private readonly send: (
      captain: NoticeCaptain,
      issue: DispatchIssue,
      signal: AbortSignal,
    ) => Promise<boolean>,
  ) {}

  public async check(
    captain: NoticeCaptain,
    issue: string,
    identifier: string,
    signal: AbortSignal,
  ) {
    const { api, ledger } = this;
    const assignee = captain.userId;
    let current: DispatchIssue | undefined;

    try {
      current = await api.issue(issue, signal);

      if (
        current?.assignee?.kind !== "agent" ||
        current.assignee.userId !== assignee ||
        current.archived ||
        closedAssignmentStates.includes(current.stateType)
      ) {
        this.warned.delete(issue);
        ledger.clearHeldAssignmentNotice(issue, assignee);

        return true;
      }

      const paused = await waitingOnPerson(api, current, signal);
      this.warned.delete(issue);

      if (paused) {
        ledger.holdAssignmentNotice(issue, assignee, identifier, this.now());

        return true;
      }
    } catch (error) {
      signal.throwIfAborted();
      ledger.holdAssignmentNotice(issue, assignee, identifier, this.now());

      if (!this.warned.has(issue)) {
        this.warned.add(issue);
        this.log.warn(
          {
            issue: identifier,
            status:
              error instanceof DispatchApiError ? error.status : undefined,
          },
          "Assignment notice can be retried",
        );
      }

      return true;
    }

    signal.throwIfAborted();

    if (ledger.confirmingAssignmentOffer(this.offersEnabled, issue, assignee)) {
      return false;
    }

    return this.send(captain, current, signal);
  }

  public async poll(
    captains: ReadonlyMap<string, NoticeCaptain>,
    signal: AbortSignal,
  ) {
    const { ledger } = this;
    const eligible = [];

    for (const row of ledger.heldAssignmentNotices()) {
      const captain = captains.get(row.assignee);

      if (!captain) {
        this.warned.delete(row.issue);
        ledger.clearHeldAssignmentNotice(row.issue, row.assignee);
      } else if (
        !ledger.confirmingAssignmentOffer(
          this.offersEnabled,
          row.issue,
          row.assignee,
        )
      ) {
        eligible.push({ ...row, captain });
      }
    }

    for (const { captain, issue, identifier } of this.rechecks.take(
      eligible,
      ({ issue, assignee }) => JSON.stringify([issue, assignee]),
    )) {
      signal.throwIfAborted();
      await this.check(captain, issue, identifier, signal);
    }
  }
}
