import { Database } from "bun:sqlite";
import type { Logger } from "pino";
import type { CommentReply, SubspaceApi } from "./api";
import type { CaptainRef } from "./protocol";
import { isMarkerIssue } from "./protocol";

type ReplyCaptain = CaptainRef & {
  available: boolean;
  reachable: boolean;
  registeredAccount?: string;
};

type ReplyDelivery = {
  wakeForReply(
    captain: CaptainRef,
    issue: string,
    comment: string,
    reserve: () => void,
    signal: AbortSignal,
  ): Promise<boolean>;
};

type Scan = {
  start: number;
  through: number;
  until: number | null;
  cursor: string | null;
};

const overlapMs = 5 * 60 * 1000;
const retryMs = 60 * 1000;
const sendsPerPoll = 5;

/** Polls the append-only comment audit feed and keeps delivery state across restarts. */
export class ReplyDispatch {
  private readonly db: Database;

  public constructor(
    path: string,
    private readonly api: Pick<SubspaceApi, "commentReplies" | "issue">,
    private readonly requests: ReplyDelivery,
    private readonly sameAccount: (a: string, b: string) => boolean,
    private readonly log: Logger,
  ) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.run(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS reply_scan (
        id INTEGER PRIMARY KEY CHECK(id=1), start INTEGER NOT NULL,
        through INTEGER NOT NULL, until INTEGER, cursor TEXT
      );
      CREATE TABLE IF NOT EXISTS replies (
        comment TEXT PRIMARY KEY, issue TEXT NOT NULL, at INTEGER NOT NULL, retryAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS replies_due ON replies(retryAt, at);
    `);
  }

  public close() {
    this.db.close();
  }

  private async scan(now: number, signal: AbortSignal) {
    this.db.run(
      "INSERT OR IGNORE INTO reply_scan(id, start, through) VALUES(1, ?, ?)",
      [now, now],
    );

    const scan = this.db
      .query<Scan, []>(
        "SELECT start, through, until, cursor FROM reply_scan WHERE id=1",
      )
      .get();

    if (!scan || (scan.until === null && now <= scan.through)) {
      return;
    }

    const from = Math.max(scan.start, scan.through - overlapMs);
    const until = scan.until ?? now;

    const part = await this.api.commentReplies(
      from,
      until,
      scan.cursor ?? undefined,
      signal,
    );

    this.db.transaction(() => {
      for (const reply of part.items) {
        this.db.run(
          "INSERT OR IGNORE INTO replies(comment, issue, at, retryAt) VALUES(?,?,?,0)",
          [reply.comment, reply.issue, reply.at],
        );
      }

      if (part.next) {
        this.db.run("UPDATE reply_scan SET until=?, cursor=? WHERE id=1", [
          until,
          part.next,
        ]);
      } else {
        this.db.run(
          "UPDATE reply_scan SET through=?, until=NULL, cursor=NULL WHERE id=1",
          [until],
        );
        this.db.run("DELETE FROM replies WHERE retryAt IS NULL AND at < ?", [
          until - overlapMs,
        ]);
      }
    })();
  }

  public async poll(
    captains: ReadonlyMap<string, ReplyCaptain>,
    now: number,
    signal: AbortSignal,
  ) {
    await this.scan(now, signal);

    const due = this.db
      .query<CommentReply, [number, number]>(
        "SELECT comment, issue, at FROM replies WHERE retryAt <= ? ORDER BY retryAt, at, comment LIMIT ?",
      )
      .all(now, sendsPerPoll);

    for (const reply of due) {
      signal.throwIfAborted();

      try {
        await this.send(reply, captains, now, signal);
      } catch {
        signal.throwIfAborted();

        // Do not reopen a reservation if transport acceptance was uncertain.
        this.db.run(
          "UPDATE replies SET retryAt=? WHERE comment=? AND retryAt IS NOT NULL",
          [now + retryMs, reply.comment],
        );
        this.log.warn(
          { comment: reply.comment },
          "Subspace reply dispatch could not confirm delivery",
        );
      }
    }
  }

  private async send(
    reply: CommentReply,
    captains: ReadonlyMap<string, ReplyCaptain>,
    now: number,
    signal: AbortSignal,
  ) {
    const issue = await this.api.issue(reply.issue, signal);
    const assignee = issue?.assignee;

    const captain =
      assignee?.kind === "agent" ? captains.get(assignee.userId) : undefined;

    const reserve = () => {
      this.db.run("UPDATE replies SET retryAt=NULL WHERE comment=?", [
        reply.comment,
      ]);
    };

    if (
      !issue ||
      issue.archived ||
      !captain ||
      !isMarkerIssue(issue.identifier)
    ) {
      reserve();

      return;
    }

    const accountMatches =
      !captain.registeredAccount ||
      this.sameAccount(captain.registeredAccount, captain.account);

    if (
      captain.available &&
      captain.reachable &&
      accountMatches &&
      (await this.requests.wakeForReply(
        captain,
        issue.identifier,
        reply.comment,
        reserve,
        signal,
      ))
    ) {
      return;
    }

    this.db.run("UPDATE replies SET retryAt=? WHERE comment=?", [
      now + retryMs,
      reply.comment,
    ]);
  }
}
