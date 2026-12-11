import { Database } from "bun:sqlite";
import { Result, Schema } from "effect";

const offerSchema = Schema.Struct({
  id: Schema.String,
  captain: Schema.String,
  account: Schema.String,
  messageID: Schema.optional(Schema.String),
  askedAt: Schema.Finite,
  deadline: Schema.Finite,
});

const trackedSchema = Schema.Struct({
  issue: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  /**
   * `asking`: one captain holds an open offer. `waiting`: a round ended and
   * the next starts at `nextRoundAt`. `accepting`: the asked captain accepted
   * and the versioned assignment is pending. `clearing`: the last round ended
   * and the give-up comment or flag clear is pending. `paused`: waiting on a
   * person and rechecked by polling. `done`: finished.
   */
  state: Schema.Literals([
    "asking",
    "waiting",
    "paused",
    "accepting",
    "clearing",
    "done",
  ]),
  round: Schema.Finite,
  start: Schema.Finite,
  /** Captain user IDs in this round's order. */
  order: Schema.Array(Schema.String),
  /** Index in `order` of the captain asked now, or of the next one to ask. */
  position: Schema.Finite,
  offer: Schema.optional(offerSchema),
  fleetClaimId: Schema.optional(Schema.String),
  fleetTurn: Schema.optional(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("legacy") }),
      Schema.Struct({
        kind: Schema.Literal("held"),
        id: Schema.String,
        expiresAt: Schema.Finite,
      }),
    ]),
  ),
  nextRoundAt: Schema.optional(Schema.Finite),
  /** Offer whose timeout or decline was already handled in chat. */
  closedOffer: Schema.optional(Schema.String),
  /**
   * Index in `order` to ask after `closedOffer` when it is not the next one:
   * an offer the chat connection could not deliver asks the same captain.
   */
  resume: Schema.optional(Schema.Finite),
  /** Give-up progress: the comment is recorded before the flag is cleared. */
  commented: Schema.optional(Schema.Boolean),
  /** Issue version after Stargate's own final write, when known. */
  doneVersion: Schema.optional(Schema.Finite),
  outcome: Schema.optional(Schema.String),
  updatedAt: Schema.Finite,
});

/**
 * An assignment listing longer than one poll's page budget, read over
 * several polls. The API cursor is bound to the same filter, so the
 * assignees and `since` are kept with it.
 */
const walkSchema = Schema.Struct({
  /** Captain user IDs the listing filters on, sorted. */
  assignees: Schema.Array(Schema.String),
  /** The listing's `updatedSince`; absent for the first start's full read. */
  since: Schema.optional(Schema.String),
  /** API cursor of the next page to read. */
  cursor: Schema.String,
  /** When the listing began (ms). */
  startedAt: Schema.Finite,
  /** Newest server `updatedAt` seen so far, the earlier cursor included. */
  newest: Schema.optional(Schema.String),
  /** Oldest `updatedAt` of a notice that is still to be sent. */
  hold: Schema.optional(Schema.String),
});

export type QueuedAssignmentControl = {
  issue: string;
  assignee: string | null;
  account: string;
  blocker: string | null;
  receipt: string;
  cycle: string | null;
  human: number;
};

export type AssignmentRequestState = {
  issue: string;
  identifier: string | null;
  assignee: string;
  cycle: string;
  attempts: number;
  lastAt: number | null;
  blocker: string | null;
  commented: number;
  escalated: number;
  issueState: string | null;
  apiWaiting: number | null;
  active: number;
};

const assignmentRequestsTable = `CREATE TABLE IF NOT EXISTS dispatch_assignment_requests (
  issue TEXT NOT NULL, assignee TEXT NOT NULL, cycle TEXT NOT NULL, identifier TEXT,
  attempts INTEGER NOT NULL, lastAt INTEGER, blocker TEXT,
  commented INTEGER NOT NULL, escalated INTEGER NOT NULL,
  issueState TEXT, apiWaiting INTEGER, active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(issue, assignee)
)`;

export type AssignmentWalk = typeof walkSchema.Type;

export type DispatchOfferRecord = typeof offerSchema.Type;

export type TrackedIssue = {
  -readonly [
    K in keyof typeof trackedSchema.Type
  ]: (typeof trackedSchema.Type)[K];
};

/**
 * Durable dispatcher state, private to the rear admiral's gateway: issues
 * already notified (behaviour 1) and offer progress (behaviour 2). Every
 * change is written before the chat message it leads to, so a restart never
 * loses a pending offer; a crash between the write and the send can at most
 * leave an offer that times out unanswered.
 */
export class DispatchLedger {
  private readonly db: Database;
  public constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.run(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;",
    );
    this.db.run(`
      CREATE TABLE IF NOT EXISTS dispatch_meta (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatch_notified (
        issue TEXT NOT NULL, assignee TEXT NOT NULL, identifier TEXT NOT NULL,
        at INTEGER NOT NULL, sent INTEGER NOT NULL,
        PRIMARY KEY(issue, assignee)
      );
      CREATE INDEX IF NOT EXISTS dispatch_notified_captain ON dispatch_notified(assignee, sent, at);
      CREATE TABLE IF NOT EXISTS dispatch_assignment_controls (
        issue TEXT NOT NULL, account TEXT NOT NULL, blocker TEXT,
        receipt TEXT PRIMARY KEY, cycle TEXT, assignee TEXT, human INTEGER NOT NULL DEFAULT 0
      );
      ${assignmentRequestsTable};
      CREATE TABLE IF NOT EXISTS dispatch_decision_outcomes (
        id TEXT PRIMARY KEY, version INTEGER
      );
      CREATE TABLE IF NOT EXISTS dispatch_issues (
        issue TEXT PRIMARY KEY, state TEXT NOT NULL, offerID TEXT,
        value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dispatch_issues_offer ON dispatch_issues(offerID);
    `);

    const columns = this.db
      .query<{ name: string }, []>(
        "PRAGMA table_info(dispatch_decision_outcomes)",
      )
      .all();

    if (!columns.some(({ name }) => name === "version")) {
      this.db.run(
        "ALTER TABLE dispatch_decision_outcomes ADD COLUMN version INTEGER",
      );
    }

    this.migrateAssignments();
  }

  private migrateAssignments() {
    this.db
      .transaction(() => {
        const tableColumns = (table: string) =>
          this.db
            .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
            .all();

        const controls = tableColumns("dispatch_assignment_controls");

        if (!controls.some(({ name }) => name === "human")) {
          this.db.run(
            "ALTER TABLE dispatch_assignment_controls ADD COLUMN human INTEGER NOT NULL DEFAULT 0",
          );
        }

        if (!controls.some(({ name }) => name === "assignee")) {
          this.db.run(
            "ALTER TABLE dispatch_assignment_controls ADD COLUMN assignee TEXT",
          );
        }

        const requests = tableColumns("dispatch_assignment_requests");

        if (!requests.some(({ name }) => name === "issueState")) {
          this.db.run(`
          ALTER TABLE dispatch_assignment_requests RENAME TO dispatch_assignment_requests_old;
          ${assignmentRequestsTable};
          INSERT INTO dispatch_assignment_requests
            (issue, assignee, cycle, attempts, lastAt, blocker, commented, escalated)
          SELECT issue, assignee, cycle, attempts, lastAt, blocker, commented, escalated
          FROM dispatch_assignment_requests_old;
          DROP TABLE dispatch_assignment_requests_old;
        `);
        } else if (!requests.some(({ name }) => name === "identifier")) {
          this.db.run(
            "ALTER TABLE dispatch_assignment_requests ADD COLUMN identifier TEXT",
          );
        }
      })
      .immediate();
  }

  public close() {
    this.db.close();
  }

  private meta(key: string): string | undefined {
    return (
      this.db
        .query<{ value: string }, [string]>(
          "SELECT value FROM dispatch_meta WHERE key=?",
        )
        .get(key)?.value ?? undefined
    );
  }

  private setMeta(key: string, value: string) {
    this.db
      .query(
        "INSERT INTO dispatch_meta(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, value);
  }

  /** Whether the first poll has recorded the existing assignments. */
  public get initialised() {
    return this.meta("initialised") === "1";
  }

  public markInitialised() {
    this.setMeta("initialised", "1");
  }

  public get assignedScanStarted() {
    return this.meta("assignedScanStarted");
  }

  public markAssignedScanStarted(value: string) {
    this.setMeta("assignedScanStarted", value);
  }

  /** Server `updatedAt` of the newest assigned issue seen (behaviour 1). */
  public get cursor() {
    return this.meta("cursor");
  }

  public set cursor(value: string | undefined) {
    if (value !== undefined) {
      this.setMeta("cursor", value);
    }
  }

  /** An unfinished assignment listing; an unreadable value starts it again. */
  public get assignmentWalk(): AssignmentWalk | undefined {
    const value = this.meta("assignmentWalk");

    if (value === undefined) {
      return undefined;
    }

    const parsed = Schema.decodeUnknownResult(
      Schema.fromJsonString(walkSchema),
    )(value);

    return Result.isSuccess(parsed) ? parsed.success : undefined;
  }

  public set assignmentWalk(value: AssignmentWalk | undefined) {
    if (value === undefined) {
      this.db
        .query("DELETE FROM dispatch_meta WHERE key=?")
        .run("assignmentWalk");
    } else {
      this.setMeta(
        "assignmentWalk",
        JSON.stringify(Schema.encodeUnknownSync(walkSchema)(value)),
      );
    }
  }

  /** One-time log flags, so a restart does not repeat a warning every poll. */
  public flag(name: string) {
    return this.meta(`flag:${name}`) === "1";
  }

  public setFlag(name: string, on: boolean) {
    if (on) {
      this.setMeta(`flag:${name}`, "1");
    } else {
      this.db
        .query("DELETE FROM dispatch_meta WHERE key=?")
        .run(`flag:${name}`);
    }
  }

  /** A strictly increasing counter: who is asked first moves on per issue. */
  public nextRotation(): number {
    return this.db
      .transaction(() => {
        const value = Number(this.meta("rotation") ?? "0");
        const current = Number.isSafeInteger(value) && value >= 0 ? value : 0;
        this.setMeta("rotation", String(current + 1));

        return current;
      })
      .immediate();
  }

  public notified(issue: string, assignee: string) {
    return (
      this.db
        .query<{ sent: number }, [string, string]>(
          "SELECT sent FROM dispatch_notified WHERE issue=? AND assignee=?",
        )
        .get(issue, assignee) !== null
    );
  }

  public recordNotified(
    issue: string,
    assignee: string,
    identifier: string,
    at: number,
    sent: boolean,
  ) {
    this.db
      .query(
        `INSERT INTO dispatch_notified(issue, assignee, identifier, at, sent) VALUES(?,?,?,?,?)
         ON CONFLICT(issue, assignee) DO UPDATE SET at=excluded.at, sent=excluded.sent
         WHERE dispatch_notified.sent=-1`,
      )
      .run(issue, assignee, identifier, Math.floor(at), sent ? 1 : 0);
  }

  public holdAssignmentNotice(
    issue: string,
    assignee: string,
    identifier: string,
    at: number,
  ) {
    this.db.run(
      "INSERT OR IGNORE INTO dispatch_notified(issue, assignee, identifier, at, sent) VALUES(?,?,?,?,-1)",
      [issue, assignee, identifier, Math.floor(at)],
    );
  }

  public heldAssignmentNotices() {
    return this.db
      .query<{ issue: string; assignee: string; identifier: string }, []>(
        "SELECT issue, assignee, identifier FROM dispatch_notified WHERE sent=-1",
      )
      .all();
  }

  public clearHeldAssignmentNotice(issue: string, assignee: string) {
    this.db.run(
      "DELETE FROM dispatch_notified WHERE issue=? AND assignee=? AND sent=-1",
      [issue, assignee],
    );
  }

  public lastAssignmentRequest(
    issue: string,
    assignee: string,
  ): number | undefined {
    return this.db
      .query<{ at: number }, [string, string]>(
        "SELECT at FROM dispatch_notified WHERE issue=? AND assignee=? AND sent=1",
      )
      .get(issue, assignee)?.at;
  }

  public lastRequestForCaptain(assignee: string): number | undefined {
    return (
      this.db
        .query<{ at: number | null }, [string]>(
          "SELECT max(at) AS at FROM dispatch_notified WHERE assignee=? AND sent IN (1,2)",
        )
        .get(assignee)?.at ?? undefined
    );
  }

  public recordAssignmentRequest(
    issue: string,
    assignee: string,
    identifier: string,
    at: number,
  ) {
    this.db
      .query(
        "INSERT INTO dispatch_notified(issue, assignee, identifier, at, sent) VALUES(?,?,?,?,1) ON CONFLICT(issue,assignee) DO UPDATE SET identifier=excluded.identifier, at=excluded.at, sent=1",
      )
      .run(issue, assignee, identifier, Math.floor(at));
  }

  public queueAssignmentControl(control: QueuedAssignmentControl) {
    this.db.run(
      "INSERT INTO dispatch_assignment_controls (issue,assignee,account,blocker,receipt,cycle,human) VALUES (?,?,?,?,?,?,?)",
      [
        control.issue,
        control.assignee,
        control.account,
        control.blocker,
        control.receipt,
        control.cycle,
        control.human,
      ],
    );
  }

  public assignmentControls() {
    return this.db
      .query<QueuedAssignmentControl & { sequence: number }, []>(
        "SELECT *, rowid AS sequence FROM dispatch_assignment_controls ORDER BY rowid",
      )
      .all();
  }

  public consumeAssignmentControl(
    input: QueuedAssignmentControl,
    apply: () => void,
  ) {
    this.db.transaction(() => {
      const clear = this.db.run(
        "DELETE FROM dispatch_assignment_controls WHERE issue=? AND account=? AND receipt=?",
        [input.issue, input.account, input.receipt],
      );

      if (clear.changes) {
        apply();
      }
    })();
  }

  public assignmentRequest(issue: string, assignee: string) {
    return this.db
      .query<AssignmentRequestState, [string, string]>(
        "SELECT * FROM dispatch_assignment_requests WHERE issue=? AND assignee=?",
      )
      .get(issue, assignee);
  }

  public currentAssignmentPause(identifier: string) {
    const rows = this.db
      .query<AssignmentRequestState, [string]>(
        `SELECT * FROM dispatch_assignment_requests
         WHERE identifier = ? COLLATE NOCASE AND active=1 AND blocker IS NOT NULL LIMIT 2`,
      )
      .all(identifier);

    return rows.length === 1 ? rows[0] : undefined;
  }

  public confirmingAssignmentOffer(
    enabled: boolean,
    issue: string,
    assignee: string,
  ) {
    const tracked = enabled ? this.tracked(issue) : undefined;

    return (
      tracked?.state === "accepting" && tracked.offer?.captain === assignee
    );
  }

  public saveAssignmentRequest(state: AssignmentRequestState) {
    this.db.run(
      `INSERT INTO dispatch_assignment_requests
        (issue, assignee, cycle, identifier, attempts, lastAt, blocker, commented, escalated, issueState, apiWaiting, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(issue, assignee) DO UPDATE SET
         cycle=excluded.cycle, identifier=excluded.identifier, attempts=excluded.attempts, lastAt=excluded.lastAt,
         blocker=excluded.blocker, commented=excluded.commented, escalated=excluded.escalated,
         issueState=excluded.issueState, apiWaiting=excluded.apiWaiting, active=excluded.active`,
      [
        state.issue,
        state.assignee,
        state.cycle,
        state.identifier,
        state.attempts,
        state.lastAt,
        state.blocker,
        state.commented,
        state.escalated,
        state.issueState,
        state.apiWaiting,
        state.active,
      ],
    );
  }

  public activeAssignmentEscalation(cycle: string) {
    return (
      this.db
        .query(
          "SELECT 1 FROM dispatch_assignment_requests WHERE cycle=? AND blocker IS NOT NULL AND active=1",
        )
        .get(cycle) !== null
    );
  }

  public recordAssignmentAttempt(
    state: AssignmentRequestState,
    identifier: string,
    at: number,
  ) {
    this.db.transaction(() => {
      this.saveAssignmentRequest({
        ...state,
        attempts: state.attempts + 1,
        lastAt: at,
      });
      this.recordAssignmentRequest(state.issue, state.assignee, identifier, at);
    })();
  }

  public updateAssignmentPresence(
    scanned: ReadonlyMap<string, unknown>,
    waiting: ReadonlyMap<string, string>,
  ) {
    const rows = this.db
      .query<{ issue: string; assignee: string }, []>(
        "SELECT issue, assignee FROM dispatch_assignment_requests WHERE active=1",
      )
      .all();

    const deactivate = this.db.query(
      "UPDATE dispatch_assignment_requests SET active=0 WHERE issue=? AND assignee=?",
    );

    this.db.transaction(() => {
      for (const { issue, assignee } of rows) {
        const current = waiting.get(issue);

        if (
          current !== assignee &&
          (current !== undefined || scanned.has(assignee))
        ) {
          deactivate.run(issue, assignee);
        }
      }
    })();
  }

  public decisionOutcomeSent(id: string, version?: number) {
    return (
      this.db
        .query(
          "SELECT id FROM dispatch_decision_outcomes WHERE id=? AND version IS ?",
        )
        .get(id, version ?? null) !== null
    );
  }

  public recordDecisionOutcomeSent(id: string, version?: number) {
    this.db
      .query(
        "INSERT INTO dispatch_decision_outcomes(id, version) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version",
      )
      .run(id, version ?? null);
  }

  public clearDecisionOutcomeSent(id: string) {
    this.db.query("DELETE FROM dispatch_decision_outcomes WHERE id=?").run(id);
  }

  /** An unreadable row is skipped, never fatal to the rest of the ledger. */
  private decode(value: string): TrackedIssue | undefined {
    const parsed = Schema.decodeUnknownResult(
      Schema.fromJsonString(trackedSchema),
    )(value);

    if (Result.isFailure(parsed)) {
      return;
    }

    return { ...parsed.success, order: [...parsed.success.order] };
  }

  public tracked(issue: string): TrackedIssue | undefined {
    const row = this.db
      .query<{ value: string }, [string]>(
        "SELECT value FROM dispatch_issues WHERE issue=?",
      )
      .get(issue);

    return row ? this.decode(row.value) : undefined;
  }

  /** Every issue that is not done, oldest change first. */
  public active(): TrackedIssue[] {
    return this.db
      .query<{ value: string }, []>(
        "SELECT value FROM dispatch_issues WHERE state <> 'done'",
      )
      .all()
      .flatMap((row) => {
        const value = this.decode(row.value);

        return value ? [value] : [];
      })
      .toSorted(
        (a, b) => a.updatedAt - b.updatedAt || a.issue.localeCompare(b.issue),
      );
  }

  public byOffer(offerID: string): TrackedIssue | undefined {
    const row = this.db
      .query<{ value: string }, [string]>(
        "SELECT value FROM dispatch_issues WHERE offerID=?",
      )
      .get(offerID);

    return row ? this.decode(row.value) : undefined;
  }

  public save(value: TrackedIssue) {
    const encoded = Schema.encodeUnknownSync(trackedSchema)(value);
    this.db
      .query(
        "INSERT INTO dispatch_issues(issue, state, offerID, value) VALUES(?,?,?,?) ON CONFLICT(issue) DO UPDATE SET state=excluded.state, offerID=excluded.offerID, value=excluded.value",
      )
      .run(
        value.issue,
        value.state,
        value.offer?.id ?? null,
        JSON.stringify(encoded),
      );
  }

  /** Bounded retention for finished work; open offers are never removed. */
  public prune(now: number, keepMs = 30 * 24 * 3_600_000) {
    for (const row of this.db
      .query<{ issue: string; value: string }, []>(
        "SELECT issue, value FROM dispatch_issues WHERE state='done'",
      )
      .all()) {
      const value = this.decode(row.value);

      if (!value || value.updatedAt < now - keepMs) {
        this.db
          .query("DELETE FROM dispatch_issues WHERE issue=?")
          .run(row.issue);
      }
    }
  }
}
