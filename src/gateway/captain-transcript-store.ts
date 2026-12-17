import type { Database } from "bun:sqlite";
import type { PublishedFile } from "../chat/attachments/attachments";
import type { ReplyChunk } from "../shared/slack-format";

const pendingCaptainJobs = "'queued','running'";

/** Status of a stored reply: a deferred source needs no delivery. */
const storedReplyStatus =
  "CASE WHEN deferDelivery=1 THEN 'done' ELSE 'responding' END";

export type CaptainCursor = {
  cursor: string | undefined;
  owner: number | null;
};

export type CaptainTranscript = {
  botKey: string;
  sessionID: string;
  from: CaptainCursor;
  cursor: string;
  owner: number | null;
  replies: {
    job: number;
    eventId: string;
    chunks: ReplyChunk[];
    files?: PublishedFile[];
  }[];
};

/** Another writer moved the transcript cursor or its outbox rows. */
export class TranscriptConflict extends Error {
  public constructor() {
    super("Transcript cursor or delivery rows changed");
  }
}

/** Captain cursor and outbox records sharing the gateway SQLite database. */
export class CaptainTranscriptRecords {
  public constructor(private readonly db: Database) {}

  /** Anchor an unbaselined captain cursor inside the caller's input transaction. */
  public anchorInput(
    botKey: string,
    sessionID: string,
    input: string,
    owner: number,
  ) {
    // Failed initial baselines still have a durable, owned lower bound.
    this.db
      .query(`UPDATE captain_cursors SET cursor=?,owner=?
        WHERE botKey=? AND session_id=? AND cursor IS NULL`)
      .run(input, owner, botKey, sessionID);
  }

  /** One cursor per pin. Old thread mappings and all outbox rows stay intact. */
  public captainCursor(botKey: string, sessionID: string): CaptainCursor {
    return this.db.transaction(() => {
      const legacy = this.db
        .query<
          { cursor: string | null; owner: number },
          [string, string]
        >(`SELECT s.cursor,j.id AS owner FROM sessions s
        JOIN jobs j ON j.conversation=s.conversation
        WHERE j.botKey=? AND s.session_id=? AND j.started=1 AND j.failure IS NOT 'context'
        ORDER BY j.id DESC LIMIT 1`)
        .get(botKey, sessionID);

      this.db
        .query(`INSERT OR IGNORE INTO captain_cursors
        (botKey,session_id,cursor,owner) VALUES (?,?,?,?)`)
        .run(botKey, sessionID, legacy?.cursor ?? null, legacy?.owner ?? null);

      const row = this.db
        .query<
          { cursor: string | null; owner: number | null },
          [string, string]
        >(
          "SELECT cursor,owner FROM captain_cursors WHERE botKey=? AND session_id=?",
        )
        .get(botKey, sessionID);

      if (!row) {
        throw new Error("Captain cursor not found");
      }

      return { cursor: row.cursor ?? undefined, owner: row.owner };
    })();
  }

  public captainBusy(botKey: string): boolean {
    return (
      this.db
        .query(`SELECT 1 FROM jobs WHERE botKey=?
      AND status IN (${pendingCaptainJobs}) LIMIT 1`)
        .get(botKey) !== null
    );
  }

  public baselineCaptain(
    botKey: string,
    sessionID: string,
    cursor: string,
  ): CaptainCursor {
    this.db
      .query(`UPDATE captain_cursors SET cursor=?
      WHERE botKey=? AND session_id=? AND cursor IS NULL`)
      .run(cursor, botKey, sessionID);

    return this.captainCursor(botKey, sessionID);
  }

  /** Atomic shared cursor and source-provenanced delivery; never broadcasts. */
  public commitCaptain(input: CaptainTranscript) {
    if (
      this.db
        .query(`UPDATE captain_cursors SET cursor=?,owner=?
      WHERE botKey=? AND session_id=? AND cursor IS ? AND owner IS ?`)
        .run(
          input.cursor,
          input.owner,
          input.botKey,
          input.sessionID,
          input.from.cursor ?? null,
          input.from.owner,
        ).changes !== 1
    ) {
      throw new TranscriptConflict();
    }

    // Native ownership selects both source and delivery mode. Digest catch-ups
    // Commit as locally delivered rows, never as pending Slack work.
    for (const reply of input.replies) {
      if (
        this.db
          .query(`INSERT OR IGNORE INTO jobs
        (eventId,botKey,conversation,channel,thread,replyParent,ircRequestChannel,user,project_chat_context,text,status,response,output_files,deferDelivery,sent)
        SELECT ?,botKey,conversation,channel,thread,replyParent,
        CASE WHEN reply_wait_until IS NOT NULL THEN ircRequestChannel END,user,project_chat_context,'',
        ${storedReplyStatus},?,?,deferDelivery,
        CASE WHEN deferDelivery=1 THEN ? ELSE 0 END
        FROM jobs WHERE botKey=? AND id=?`)
          .run(
            reply.eventId,
            JSON.stringify(reply.chunks),
            reply.files?.length ? JSON.stringify(reply.files) : null,
            reply.chunks.length,
            input.botKey,
            reply.job,
          ).changes !== 1
      ) {
        throw new TranscriptConflict();
      }
    }

    // Let only the recovery row retain IRC progress provenance.
    this.reconcileReplies(input);
  }

  /** An inconsistent projection may already include later native work.
   * Keep the previous cursor until the outbox includes the missing job's
   * reply or the bounded wait expires. All changes share the cursor transaction.
   */
  private reconcileReplies(input: CaptainTranscript) {
    const waiting = this.db
      .query<{ id: number; until: number }, [string, string]>(
        `SELECT id,reply_wait_until AS until FROM jobs
         WHERE botKey=? AND pinned_session=? AND reply_wait_until IS NOT NULL`,
      )
      .all(input.botKey, input.sessionID);

    for (const { id, until } of waiting) {
      if (
        Date.now() < until &&
        !input.replies.some((reply) => reply.job === id)
      ) {
        throw new TranscriptConflict();
      }

      this.db.query("UPDATE jobs SET reply_wait_until=NULL WHERE id=?").run(id);
    }
  }

  public appendCaptainTranscript(input: CaptainTranscript): boolean {
    return this.db.transaction(() => {
      if (this.captainBusy(input.botKey)) {
        return false;
      }

      this.commitCaptain(input);

      return true;
    })();
  }
}
