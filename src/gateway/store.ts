import { ProjectChatReceipts } from "./project-chat";
import { PermissionDenials } from "./permission-denials";
import { InitiativeUpdateRecords } from "./initiative-update-store";
import { MorningSummaryRecords } from "./morning-summary-store";
import { Database } from "bun:sqlite";
import { Schema } from "effect";
import { ActivityRecords } from "../chat/activity/store";
import type { PublishedFile } from "../chat/attachments/attachments";
import { AttachmentRecords } from "../chat/attachments/store";
import { SlackDecisionRecords } from "../chat/questions/slack-decision-store";
import { BackgroundCases } from "../chat/questions/background-questions";
import { cancellationNotice } from "./cancellation";
import { fleetJobSchema } from "../coordination/fleet/protocol";
import type { IrcOperations } from "../transports/irc/store-contract";
import { FleetJobRecords } from "./fleet-job-store";
import { IrcAdmission } from "./irc-admission";
import {
  type CaptainCursor,
  type CaptainTranscript,
  CaptainTranscriptRecords,
  TranscriptConflict,
} from "./captain-transcript-store";
import { type StoredJob, decodeJob, decodeStoredJob } from "./row-codec";
import { initializeStoreSchema } from "./store-schema";
import {
  type ThreadFollowUp,
  ThreadFollowUpRecords,
} from "./thread-followup-store";
import { TranscriptRecords } from "./transcript-store";
import { MetaRecords } from "../chat/meta-commands/store";
import { notificationContextSchema } from "../notifications/preferences/notifications";
import type { QuestionOffer } from "../chat/questions/questions";
import { QuestionRecords } from "../chat/questions/store";
import { type RequestFailure, failureText } from "../shared/request-failure";
import type { ReplyChunk } from "../shared/slack-format";
import type { Incoming, Job, ReplyOptions } from "./store-types";
import { type JobStatus, pendingJobs, unfinishedJobs } from "./job-status";
import { QueueAdmission } from "./queue-admission";
import type { TurnProgress } from "../shared/turn-progress";
import { UpdateNotices } from "../automation/maintenance/update-notice";

import { IrcTimers } from "./irc-timers";
import { TeamsTimers } from "./teams-timers";

export { TranscriptConflict } from "./captain-transcript-store";

export { jobStatuses, pendingJobs, unfinishedJobs } from "./job-status";

export type {
  CaptainCursor,
  CaptainTranscript,
  Incoming,
  Job,
  JobStatus,
  ThreadFollowUp,
};

/** Status of a stored reply: a deferred source needs no delivery. */
const storedReplyStatus =
  "CASE WHEN deferDelivery=1 THEN 'done' ELSE 'responding' END";

/**
 * An accepted Stop. A queued job settles at once with the notice (the one
 * parameter); a running job keeps its status and its worker sees the flag.
 */
const stopJob = `UPDATE jobs SET cancel_requested=1,
  response=CASE WHEN status='queued' THEN ? ELSE response END,
  failure=CASE WHEN status='queued' THEN 'cancelled' ELSE failure END,
  status=CASE WHEN status='queued' THEN 'responding' ELSE status END`;

/**
 * `respond` was called for a job that is not running. Nothing was written:
 * a stored reply is never replaced, and a queued job has no reply.
 */
export class JobTransitionRefused extends Error {
  public constructor(
    public readonly job: number,
    public readonly status: JobStatus,
  ) {
    super(`Job ${job} is ${status}; a reply needs a running job`);
  }
}

export class Store {
  public readonly projectChat: ProjectChatReceipts;
  public readonly permissionDenials: PermissionDenials;
  public readonly backgroundCases: BackgroundCases;
  public readonly questions: QuestionRecords;
  public readonly slackDecisions: SlackDecisionRecords;
  public readonly morningSummaries: MorningSummaryRecords;
  public readonly initiativeUpdates: InitiativeUpdateRecords;
  public readonly meta: MetaRecords;
  public readonly attachmentRecords: AttachmentRecords;
  public readonly activityRecords: ActivityRecords;
  public readonly fleet: FleetJobRecords;
  public readonly ircTimers: IrcTimers;
  public readonly teamsTimers: TeamsTimers;
  public readonly threadFollowUps: ThreadFollowUpRecords;
  public readonly transcript: TranscriptRecords;
  public readonly irc: IrcOperations;
  private readonly captainTranscripts: CaptainTranscriptRecords;
  private readonly ircAdmission: IrcAdmission;
  private readonly db: Database;
  public readonly admission: QueueAdmission;
  public readonly updateNotices: UpdateNotices;
  public constructor(
    path: string,
    createIrcRecords: (db: Database) => IrcOperations,
  ) {
    this.db = new Database(path, { create: true, strict: true });
    this.backgroundCases = new BackgroundCases(this.db);
    this.updateNotices = new UpdateNotices(this.db);
    initializeStoreSchema(this.db);
    this.admission = new QueueAdmission(this.db);
    this.questions = new QuestionRecords(this.db);
    this.slackDecisions = new SlackDecisionRecords(this.db);
    this.morningSummaries = new MorningSummaryRecords(this.db);
    this.initiativeUpdates = new InitiativeUpdateRecords(this.db);
    this.meta = new MetaRecords(this.db);
    this.attachmentRecords = new AttachmentRecords(this.db);
    this.activityRecords = new ActivityRecords(this.db);
    this.fleet = new FleetJobRecords(this.db);
    this.ircTimers = new IrcTimers(this.db, this);
    this.teamsTimers = new TeamsTimers(this.db, this);
    this.transcript = new TranscriptRecords(this.db);
    this.captainTranscripts = new CaptainTranscriptRecords(this.db);
    this.irc = createIrcRecords(this.db);
    this.threadFollowUps = new ThreadFollowUpRecords(this.db, this, this.irc);
    this.ircAdmission = new IrcAdmission(this.db, this, this.irc);
    this.projectChat = new ProjectChatReceipts(this.db);
    this.permissionDenials = new PermissionDenials(this.db);
  }

  public enqueue(input: Incoming, fixedReply?: string): boolean {
    if (
      this.permissionDenials.has(input.botKey, input.eventId) ||
      this.db
        .query(
          `SELECT 1 FROM ignored_events WHERE botKey=? AND eventId=?
           UNION ALL SELECT 1 FROM irc_burst_messages WHERE botKey=? AND eventId=?
           UNION ALL SELECT 1 FROM thread_followups WHERE botKey=? AND eventId=? LIMIT 1`,
        )
        .get(
          input.botKey,
          input.eventId,
          input.botKey,
          input.eventId,
          input.botKey,
          input.eventId,
        ) !== null
    ) {
      return false;
    }

    return (
      this.db
        .query(`INSERT OR IGNORE INTO jobs
      (eventId,botKey,conversation,channel,thread,ircRequestChannel,replyParent,user,text,input_files,deferDelivery,sender,gate,textMention,received,retry_at,fleet_context,notification_context,slack_reaction,project_chat_context,status,response)
      VALUES ($eventId,$botKey,$conversation,$channel,$thread,$ircRequestChannel,$replyParent,$user,$text,$files,$deferDelivery,$sender,$gate,$textMention,$received,$retryAt,$fleet,$notification,$slackReaction,$projectChat,$status,$response)`)
        .run({
          $status: fixedReply === undefined ? "queued" : "responding",
          $response:
            fixedReply === undefined ? null : JSON.stringify([fixedReply]),
          $eventId: input.eventId,
          $botKey: input.botKey,
          $conversation: input.conversation,
          $channel: input.channel,
          $thread: input.thread,
          $ircRequestChannel: input.ircRequestChannel ?? null,
          $replyParent: input.replyParent ?? null,
          $user: input.user,
          $text: input.text,
          $files: input.files?.length ? JSON.stringify(input.files) : null,
          $deferDelivery: input.deferDelivery ? 1 : 0,
          $sender: input.sender ?? null,
          $gate: input.gate ?? null,
          $textMention: input.textMention ?? null,
          $notification: input.notification
            ? JSON.stringify(
                Schema.decodeUnknownSync(notificationContextSchema)(
                  input.notification,
                ),
              )
            : null,
          $slackReaction: input.slackReaction
            ? JSON.stringify(input.slackReaction)
            : null,
          $projectChat: input.projectChat
            ? JSON.stringify(input.projectChat)
            : null,
          $received: input.received ?? null,
          $retryAt: input.notBefore ?? 0,
          $fleet: input.fleet
            ? JSON.stringify(
                Schema.decodeUnknownSync(fleetJobSchema)(input.fleet),
              )
            : null,
        }).changes > 0
    );
  }

  /**
   * A held voice message that did not name the bot is deleted. Only its event
   * ID remains, in a separate table, so Slack redelivery is deduplicated.
   */
  public discard(id: number) {
    this.db.transaction(() => {
      this.db
        .query(`INSERT OR IGNORE INTO ignored_events (botKey,eventId)
        SELECT botKey,eventId FROM jobs WHERE id=? AND status='queued' AND gate='spoken'`)
        .run(id);
      this.db
        .query(
          "DELETE FROM jobs WHERE id=? AND status='queued' AND gate='spoken'",
        )
        .run(id);
    })();
  }

  /** A held voice message named the bot: it is now an ordinary request. */
  public admitSpoken(id: number) {
    return (
      this.db
        .query(
          "UPDATE jobs SET gate='admitted' WHERE id=? AND status='queued' AND gate='spoken'",
        )
        .run(id).changes > 0
    );
  }

  /** Peer captain messages in a conversation whose Slack time is after `since`. */
  public peerTurns(conversation: string, since: number): number {
    return this.db
      .query<{ eventId: string }, [string]>(
        "SELECT eventId FROM jobs WHERE conversation=? AND sender='captain' ORDER BY id DESC LIMIT 600",
      )
      .all(conversation)
      .filter(({ eventId }) => {
        const ts = Number(eventId.slice(eventId.lastIndexOf(":") + 1));

        return Number.isFinite(ts) && ts * 1000 >= since;
      }).length;
  }

  public latestActivity(botKey: string, conversation: string): Job | null {
    return decodeJob(
      this.db
        .query<StoredJob, [string, string]>(
          "SELECT * FROM jobs WHERE botKey=? AND conversation=? AND activity IS NOT NULL ORDER BY id DESC LIMIT 1",
        )
        .get(botKey, conversation),
    );
  }

  public latestBotActivity(botKey: string): Job | null {
    return decodeJob(
      this.db
        .query<StoredJob, [string]>(
          "SELECT * FROM jobs WHERE botKey=? AND activity IS NOT NULL ORDER BY id DESC LIMIT 1",
        )
        .get(botKey),
    );
  }

  /** Persist admission correlation before the backend submits any native work. */
  public saveInput(
    botKey: string,
    id: number,
    input: string,
    sessionID?: string,
  ) {
    this.db.transaction(() => {
      if (
        this.db
          .query(
            "UPDATE jobs SET input=? WHERE botKey=? AND id=? AND status='running' AND input IS NULL",
          )
          .run(input, botKey, id).changes !== 1
      ) {
        throw new Error("Native input could not be recorded");
      }

      // Failed initial baselines still have a durable, owned lower bound.
      if (sessionID) {
        this.captainTranscripts.anchorInput(botKey, sessionID, input, id);
      }
    })();
  }

  public jobByInput(botKey: string, input: string): Job | null {
    return decodeJob(
      this.db
        .query<StoredJob, [string, string]>(
          "SELECT * FROM jobs WHERE botKey=? AND input=? ORDER BY id DESC LIMIT 1",
        )
        .get(botKey, input),
    );
  }

  /** Native approval candidates are executing inputs, never queued chat text. */
  public permissionCandidates(botKey: string): Job[] {
    return this.db
      .query<StoredJob, [string]>(
        "SELECT * FROM jobs WHERE botKey=? AND status='running' AND input IS NOT NULL ORDER BY id LIMIT 32",
      )
      .all(botKey)
      .map((item) => decodeStoredJob(item));
  }

  /** One cursor per pin. Old thread mappings and all outbox rows stay intact. */
  public captainCursor(botKey: string, sessionID: string): CaptainCursor {
    return this.captainTranscripts.captainCursor(botKey, sessionID);
  }

  public captainBusy(botKey: string): boolean {
    return this.captainTranscripts.captainBusy(botKey);
  }

  public baselineCaptain(
    botKey: string,
    sessionID: string,
    cursor: string,
  ): CaptainCursor {
    return this.captainTranscripts.baselineCaptain(botKey, sessionID, cursor);
  }

  public interruptedInput(botKey: string): string | undefined {
    return this.db
      .query<{ input: string }, [string]>(
        "SELECT input FROM jobs WHERE botKey=? AND status='running' AND input IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .get(botKey)?.input;
  }

  public appendCaptainTranscript(input: CaptainTranscript): boolean {
    return this.captainTranscripts.appendCaptainTranscript(input);
  }

  public follows(conversation: string): boolean {
    return (
      this.db
        .query(
          "SELECT 1 FROM jobs WHERE conversation = ? AND (gate IS NULL OR gate='admitted') LIMIT 1",
        )
        .get(conversation) !== null
    );
  }

  public session(conversation: string): string | undefined {
    return this.db
      .query<{ session_id: string }, [string]>(
        "SELECT session_id FROM sessions WHERE conversation = ?",
      )
      .get(conversation)?.session_id;
  }

  public saveSession(conversation: string, id: string, cursor?: string) {
    this.db
      .query(
        "INSERT INTO sessions (conversation,session_id,cursor) VALUES (?,?,?)",
      )
      .run(conversation, id, cursor ?? null);
  }

  public unfinished(conversation: string) {
    return (
      this.db
        .query(`SELECT 1 FROM jobs WHERE conversation=?
        AND status IN (${unfinishedJobs}) LIMIT 1`)
        .get(conversation) !== null
    );
  }

  /**
   * Advance the cursor and queue its replies in one transaction. Refuses when
   * the cursor moved or a turn is pending; that turn reads the same history.
   * `requeue` retries failed rows of this thread with their stored text. Any
   * row that cannot be inserted or requeued rolls the whole change back.
   */
  public appendTranscript(input: {
    botKey: string;
    conversation: string;
    from: string | undefined;
    cursor: string;
    replies: {
      eventId: string;
      chunks: ReplyChunk[];
      files?: PublishedFile[];
    }[];
    requeue?: string[];
  }): number | undefined {
    return this.db.transaction(() => {
      const target = this.transcript.transcriptTarget(
        input.botKey,
        input.conversation,
      );

      if (
        !target ||
        this.db
          .query(`SELECT 1 FROM jobs WHERE conversation=?
          AND status IN (${pendingJobs}) LIMIT 1`)
          .get(input.conversation) !== null ||
        this.db
          .query(
            "UPDATE sessions SET cursor=? WHERE conversation=? AND cursor IS ?",
          )
          .run(input.cursor, input.conversation, input.from ?? null).changes ===
          0
      ) {
        return;
      }

      let queued = 0;

      for (const eventId of input.requeue ?? []) {
        queued += this.db
          .query(`UPDATE jobs SET status=${storedReplyStatus},
          sent=CASE WHEN deferDelivery=1 THEN COALESCE(json_array_length(response),0) ELSE sent END,
          attempts=0,retry_at=0
          WHERE botKey=? AND conversation=? AND eventId=? AND status='failed' AND failure IS NOT 'muted'`)
          .run(input.botKey, input.conversation, eventId).changes;
      }

      for (const reply of input.replies) {
        queued += this.db
          .query(`INSERT OR IGNORE INTO jobs
          (eventId,botKey,conversation,channel,thread,replyParent,user,project_chat_context,text,status,response,output_files,deferDelivery,sent)
          VALUES (?,?,?,?,?,?,?,?,'',?,?,?,?,?)`)
          .run(
            reply.eventId,
            input.botKey,
            input.conversation,
            target.channel,
            target.thread,
            target.replyParent,
            target.user,
            target.projectChat ? JSON.stringify(target.projectChat) : null,
            target.deferDelivery ? "done" : "responding",
            JSON.stringify(reply.chunks),
            reply.files?.length ? JSON.stringify(reply.files) : null,
            target.deferDelivery ? 1 : 0,
            target.deferDelivery ? reply.chunks.length : 0,
          ).changes;
      }

      // An existing row would be skipped silently; never advance past it.
      if (queued !== input.replies.length + (input.requeue?.length ?? 0)) {
        throw new TranscriptConflict();
      }

      return queued;
    })();
  }

  public ready(
    botKey: string,
    now: number,
    limit: number,
    serial = false,
    holdQueued = false,
    pinnedSession?: string,
  ): Job[] {
    this.ircTimers.releaseDue(botKey, now);

    return this.admission.ready(
      botKey,
      now,
      limit,
      serial,
      holdQueued,
      pinnedSession,
    );
  }

  public holdCompaction(session: string, unsubmittedJob?: number) {
    return this.admission.holdCompaction(session, unsubmittedJob);
  }

  public running(id: number, expectedText?: string, pinnedSession?: string) {
    return this.admission.running(id, expectedText, pinnedSession);
  }

  public started(id: number) {
    this.db
      .query("UPDATE jobs SET started=1 WHERE id=? AND status='running'")
      .run(id);
  }

  public cancel(
    botKey: string,
    target: {
      id: number;
      user: string;
      channel: string;
      thread: string;
      ts: string;
    },
  ) {
    // Never infer a target from the conversation's most recent request.
    return (
      this.db
        .query(`${stopJob}
      WHERE botKey=? AND id=? AND user=? AND channel=? AND thread=?
      AND status IN (${pendingJobs}) AND EXISTS (
        SELECT 1 FROM previews WHERE job=jobs.id AND part=0 AND ts=?)`)
        .run(
          JSON.stringify([cancellationNotice]),
          botKey,
          target.id,
          target.user,
          target.channel,
          target.thread,
          target.ts,
        ).changes > 0
    );
  }

  /**
   * Request Stop for the active (queued or running) turn of one request in
   * one conversation; a queued one settles at once with the stop notice.
   * IRC Stop by reaction; Slack's button uses `cancel`.
   */
  public cancelTurn(
    botKey: string,
    conversation: string,
    thread: string,
  ): number | undefined {
    return this.db.transaction(() => {
      const row = this.db
        .query<{ id: number }, [string, string, string]>(`SELECT id FROM jobs
        WHERE botKey=? AND conversation=? AND thread=?
        AND status IN (${pendingJobs}) ORDER BY id DESC LIMIT 1`)
        .get(botKey, conversation, thread);

      if (!row) {
        return;
      }

      this.db
        .query(`${stopJob}
        WHERE id=? AND status IN (${pendingJobs})`)
        .run(JSON.stringify([cancellationNotice]), row.id);

      return row.id;
    })();
  }

  public queuedJob(botKey: string, eventId: string) {
    return this.db
      .query<{ id: number; status: JobStatus }, [string, string]>(
        "SELECT id,status FROM jobs WHERE botKey=? AND eventId=?",
      )
      .get(botKey, eventId);
  }

  public jobByEvent(botKey: string, eventId: string): Job | null {
    return decodeJob(
      this.db
        .query<StoredJob, [string, string, string, string]>(
          `SELECT * FROM jobs WHERE botKey=? AND eventId=?
           UNION ALL SELECT j.* FROM irc_burst_messages b JOIN jobs j
             ON j.id=b.job AND j.botKey=b.botKey
           WHERE b.botKey=? AND b.eventId=? LIMIT 1`,
        )
        .get(botKey, eventId, botKey, eventId),
    );
  }

  /** New opt-in human intake: persist ancestry and explicit invitation atomically. */
  public enqueueIrcHuman(input: Incoming, invited: boolean): boolean {
    return this.ircAdmission.enqueueIrcHuman(input, invited);
  }

  /**
   * Coalesce only consecutively admitted human messages before work starts.
   * Original sources remain durable; event aliases never invent a native input.
   * Host receive time owns the deadline, not sender-controlled server-time tags.
   */
  public enqueueIrcBurst(
    input: Incoming,
    options: {
      quietMs: number;
      policy: string;
      source: string;
      originalText: string;
      invited: boolean;
      /** Preserve the preexisting humanWakeChannels-only intake bookkeeping. */
      trackThreads: boolean;
      now?: number;
    },
  ): boolean {
    return this.ircAdmission.enqueueIrcBurst(input, options);
  }

  /** Called only for an exact locally-correlated, SASL-account-confirmed own echo. */
  public ircPublished(
    botKey: string,
    channel: string,
    msgid: string,
    request: string,
    wireRoot?: string,
  ) {
    return this.ircAdmission.ircPublished(
      botKey,
      channel,
      msgid,
      request,
      wireRoot,
    );
  }

  public jobStatus(botKey: string, id: number): JobStatus | undefined {
    return this.db
      .query<{ status: JobStatus }, [string, number]>(
        "SELECT status FROM jobs WHERE botKey=? AND id=?",
      )
      .get(botKey, id)?.status;
  }

  /** Public outbox text only. Deferred runs also include their local catch-ups. */
  public scheduledResult(
    botKey: string,
    id: number,
  ):
    | {
        text: string;
        status: JobStatus;
        failure: RequestFailure | null;
      }
    | undefined {
    const job = this.db
      .query<
        {
          status: JobStatus;
          failure: RequestFailure | null;
          conversation: string;
          deferDelivery: number;
        },
        [string, number]
      >(
        "SELECT status,failure,conversation,deferDelivery FROM jobs WHERE botKey=? AND id=?",
      )
      .get(botKey, id);

    if (!job) {
      return;
    }

    // Iterate bounded public chunks; never select prompts, inputs or file metadata.
    const parts = this.db
      .query<{ text: string }, [string, number, number, string, number]>(
        `SELECT substr(CASE p.type WHEN 'object' THEN json_extract(p.value,'$.text') ELSE p.value END,1,12000) AS text FROM jobs j,json_each(j.response) p
      WHERE j.botKey=? AND (j.id=? OR (?=1 AND j.conversation=?
      AND j.deferDelivery=1 AND j.id>? AND j.eventId LIKE 'transcript:%'))
      ORDER BY j.id,CAST(p.key AS INTEGER)`,
      )
      .iterate(botKey, id, job.deferDelivery, job.conversation, id);

    let text = "";

    for (const part of parts) {
      text = `${text}${text ? "\n\n" : ""}${part.text}`.slice(0, 12_000);

      if (text.length === 12_000) {
        break;
      }
    }

    return { text, status: job.status, failure: job.failure };
  }

  /**
   * An accepted Stop replaces the reply with its notice, except for the first
   * `keep` chunks: settled public text that already happened. The optional
   * transcript cursor advances in the same transaction; if it moved, this
   * throws `TranscriptConflict` and nothing is written.
   */
  public respond(
    id: number,
    chunks: ReplyChunk[],
    failure?: RequestFailure,
    options: ReplyOptions = {},
  ) {
    return this.db.transaction(() => {
      const job = this.db
        .query<
          { cancel_requested: number; conversation: string; status: JobStatus },
          [number]
        >("SELECT cancel_requested, conversation, status FROM jobs WHERE id=?")
        .get(id);

      if (!job) {
        throw new Error("Response job not found");
      }

      if (job.status !== "running") {
        throw new JobTransitionRefused(id, job.status);
      }

      const cancelled = job.cancel_requested === 1;

      // A missing answer cannot advance its own cursor.
      if (options.captain && options.replyWaitUntil !== undefined) {
        throw new TranscriptConflict();
      }

      const stage = options.outcome;

      if (!cancelled && stage) {
        this.saveTurnProgress(id, { stage, observedAt: Date.now() });
      }

      const response = cancelled
        ? [...chunks.slice(0, options.keep ?? 0), cancellationNotice]
        : chunks;

      this.db
        .query(
          "UPDATE jobs SET started=1,status='responding',response=?,failure=?,sent=0,output_files=?,reply_wait_until=? WHERE id=? AND status='running'",
        )
        .run(
          JSON.stringify(response),
          cancelled ? "cancelled" : (failure ?? null),
          !cancelled && !failure && options.files?.length
            ? JSON.stringify(options.files)
            : null,
          cancelled ? null : (options.replyWaitUntil ?? null),
          id,
        );

      // A moved cursor means another writer queued some of this text.
      if (
        options.transcript &&
        this.db
          .query(
            "UPDATE sessions SET cursor=? WHERE conversation=? AND cursor IS ?",
          )
          .run(
            options.transcript.cursor,
            job.conversation,
            options.transcript.from ?? null,
          ).changes === 0
      ) {
        throw new TranscriptConflict();
      }

      if (options.captain) {
        this.captainTranscripts.commitCaptain(options.captain);
      }

      return response;
    })();
  }

  public failure(id: number): RequestFailure | undefined {
    return (
      this.db
        .query<{ failure: RequestFailure | null }, [number]>(
          "SELECT failure FROM jobs WHERE id=?",
        )
        .get(id)?.failure ?? undefined
    );
  }

  /** Chunks confirmed so far: forward only, within the stored reply. */
  public sent(id: number, count: number, slackTs?: string) {
    const advance = () =>
      this.db
        .query(`UPDATE jobs SET sent=? WHERE id=? AND status='responding'
        AND ?>=sent AND ?<=json_array_length(response)`)
        .run(count, id, count, count).changes > 0;

    if (!slackTs) {
      return advance();
    }

    return this.db.transaction(() => {
      if (!advance()) {
        return false;
      }

      this.savePreview(id, count - 1, slackTs);

      return true;
    })();
  }

  /** Confirmed reply chunks (including previews) and crew activity posts. */
  public slackReplyThread(botKey: string, channel: string, ts: string) {
    const matches = this.db
      .query<
        { thread: string },
        { $botKey: string; $channel: string; $ts: string }
      >(
        `SELECT j.thread FROM previews p JOIN jobs j ON j.id=p.job
         WHERE p.ts=$ts AND j.botKey=$botKey AND j.channel=$channel
         UNION
         SELECT thread FROM jobs WHERE botKey=$botKey AND channel=$channel
         AND activity IS NOT NULL AND json_extract(activity,'$.ts')=$ts LIMIT 2`,
      )
      .all({ $ts: ts, $botKey: botKey, $channel: channel });

    return matches.length === 1 ? matches[0]?.thread : undefined;
  }

  public previews(id: number): { part: number; ts: string }[] {
    return this.db
      .query<{ part: number; ts: string }, [number]>(
        "SELECT part,ts FROM previews WHERE job=? ORDER BY part",
      )
      .all(id);
  }

  public savePreview(id: number, part: number, ts: string) {
    this.db
      .query("INSERT INTO previews (job,part,ts) VALUES (?,?,?)")
      .run(id, part, ts);
  }

  public removePreview(id: number, part: number) {
    this.db.query("DELETE FROM previews WHERE job=? AND part=?").run(id, part);
  }

  /**
   * End a job whose reply is stored. A queued job has no reply, so it can
   * only fail (access was removed before its turn).
   */
  public finish(id: number, status: "done" | "failed" = "done") {
    return this.db.transaction(() => {
      const changed =
        this.db
          .query(`UPDATE jobs SET status=? WHERE id=?
          AND (status='responding' OR (status='queued' AND ?='failed'))`)
          .run(status, id, status).changes > 0;

      if (changed) {
        this.db.query("DELETE FROM delivery_units WHERE job=?").run(id);
      }

      return changed;
    })();
  }

  /** Intentional notification suppression, never cancellation or reply delivery. */
  public suppressNotification(id: number) {
    return (
      this.db
        .query(`UPDATE jobs SET status='failed',failure='muted'
      WHERE id=? AND status='queued'
      AND json_extract(notification_context,'$.wake')='ordinary'`)
        .run(id).changes === 1
    );
  }

  /** A preference-store fault backs off only chat; exempt native/cron work may pass. */
  public holdNotification(id: number, until: number) {
    return (
      this.db
        .query(`UPDATE jobs SET notification_held=1,retry_at=?
      WHERE id=? AND status='queued' AND notification_context IS NOT NULL`)
        .run(until, id).changes === 1
    );
  }

  /**
   * A transport's delivery plan for one stored reply chunk and how many of
   * its units (IRC lines or multiline batches) were confirmed. The first
   * plan wins, so a retry splits the chunk exactly as before and resends
   * only the units after `done`.
   */
  public deliveryPlan(job: number, part: number, plan: string) {
    this.db
      .query(
        "INSERT OR IGNORE INTO delivery_units (job,part,plan) VALUES (?,?,?)",
      )
      .run(job, part, plan);

    const row = this.db
      .query<{ plan: string; done: number }, [number, number]>(
        "SELECT plan,done FROM delivery_units WHERE job=? AND part=?",
      )
      .get(job, part);

    if (!row) {
      throw new Error("Delivery plan not found");
    }

    return row;
  }

  /**
   * Replace a stored plan whose first `done` units are unchanged, for a
   * transport that must re-split the rest (IRC: multiline lost before a
   * retry). Progress stays.
   */
  public replaceDeliveryPlan(job: number, part: number, plan: string) {
    this.db
      .query("UPDATE delivery_units SET plan=? WHERE job=? AND part=?")
      .run(plan, job, part);
  }

  public deliveredUnits(job: number, part: number, done: number) {
    this.db
      .query("UPDATE delivery_units SET done=? WHERE job=? AND part=?")
      .run(done, job, part);
  }

  /** Count a failed delivery attempt and delay the next one. */
  public retry(id: number, now: number) {
    return (
      this.db
        .query(
          "UPDATE jobs SET attempts=attempts+1,retry_at=? WHERE id=? AND status='responding'",
        )
        .run(now, id).changes > 0
    );
  }

  public recover(
    botKey: string,
    retainedQuestionInputs: readonly string[] = [],
  ) {
    this.admission.recoverInitialBriefings(botKey);
    // Unknown tool outcomes require a backend-specific execution identifier for reconciliation.
    this.db
      .query(`UPDATE jobs SET status='responding',response=CASE WHEN cancel_requested=1 THEN ? ELSE ? END,sent=0,
      failure=CASE WHEN cancel_requested=1 THEN 'cancelled' ELSE 'interrupted' END
      WHERE botKey=? AND status='running'${retainedQuestionInputs.length > 0 ? ` AND (input IS NULL OR input NOT IN (${retainedQuestionInputs.map(() => "?").join(",")}))` : ""}`)
      .run(
        JSON.stringify([cancellationNotice]),
        JSON.stringify([failureText("interrupted")]),
        botKey,
        ...retainedQuestionInputs,
      );
  }

  public saveTurnProgress(id: number, progress: TurnProgress) {
    const { stage, observedAt, disconnected } = progress;
    this.db
      .query(`UPDATE jobs SET progressStage=?,progressAt=?,progressDisconnected=?,
       failure=CASE WHEN progressStage='delayed' AND failure='history' THEN NULL ELSE failure END
       WHERE id=? AND (status='running' OR (status='done' AND ?='completed'))`)
      .run(stage, observedAt, disconnected ? 1 : 0, id, stage);
  }
  public requestProgress(ship: string, request?: number, at = Date.now()) {
    return this.db
      .query<
        {
          request: number;
          stage: TurnProgress["stage"];
          observedAt: number;
          offline: number;
          status: JobStatus;
          failure: RequestFailure | null;
        },
        [string, number | null]
      >(
        `SELECT id AS request,progressStage AS stage,progressAt AS observedAt,progressDisconnected AS offline,status,failure FROM jobs
       WHERE botKey=? AND progressStage IS NOT NULL AND id=COALESCE(?,id) ORDER BY id DESC LIMIT 16`,
      )
      .all(ship, request ?? null)
      .map(({ offline, ...row }) => ({
        ...row,
        disconnected: !!offline,
        stale:
          row.status === "running" &&
          row.stage !== "completed" &&
          at - row.observedAt > 60_000,
      }));
  }
  public offerQuestion(offer: QuestionOffer): QuestionOffer | undefined {
    return this.db.transaction(() => {
      this.db
        .query(
          "INSERT OR IGNORE INTO native_questions(token,botKey,formID,sessionID,inputID,jobID,fingerprint,expires,state,notified,recovering,recorded,publicationStarted) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          offer.token,
          offer.botKey,
          offer.formID,
          offer.sessionID,
          offer.inputID,
          offer.jobID,
          offer.fingerprint,
          offer.expires,
          offer.state,
          offer.notified,
          offer.recovering,
          Date.now(),
          offer.publicationStarted ?? 0,
        );

      const existing = this.db
        .query<QuestionOffer, [string, string, string]>(
          "SELECT * FROM native_questions WHERE botKey=? AND sessionID=? AND formID=?",
        )
        .get(offer.botKey, offer.sessionID, offer.formID);

      if (
        !existing ||
        existing.inputID !== offer.inputID ||
        existing.jobID !== offer.jobID ||
        existing.fingerprint !== offer.fingerprint
      ) {
        return;
      }

      // A clarification creates a thread on the original request, never a new source.
      this.db
        .query(
          "UPDATE jobs SET replyParent=COALESCE(replyParent,thread) WHERE id=? AND botKey=? AND input=? AND status='running'",
        )
        .run(offer.jobID, offer.botKey, offer.inputID);

      return existing;
    })();
  }

  /** A deleted native session is unknown work, never a successful completion. */
  public failQuestionRecovery(offer: QuestionOffer) {
    this.db.transaction(() => {
      this.db
        .query(
          `UPDATE jobs SET status='responding',response=CASE WHEN cancel_requested=1 THEN ? ELSE ? END,failure=CASE WHEN cancel_requested=1 THEN 'cancelled' ELSE 'interrupted' END,sent=0 WHERE id=? AND botKey=? AND input=? AND status='running' AND EXISTS(SELECT 1 FROM native_questions WHERE token=? AND recovering=1)`,
        )
        .run(
          JSON.stringify([cancellationNotice]),
          JSON.stringify([failureText("interrupted")]),
          offer.jobID,
          offer.botKey,
          offer.inputID,
          offer.token,
        );
      this.db
        .query(
          "UPDATE native_questions SET state='closed',recovering=0 WHERE token=?",
        )
        .run(offer.token);
    })();
  }

  /** Thirty days of settled history. Active native work and recovery holds survive. */
  public pruneIrcHistory(botKey: string, now: number) {
    this.ircAdmission.pruneIrcHistory(botKey, now);
  }

  public finishQuestionRecovery(offer: QuestionOffer) {
    this.db.transaction(() => {
      this.db
        .query(
          "UPDATE jobs SET status=CASE WHEN cancel_requested=1 THEN 'responding' ELSE 'done' END,response=CASE WHEN cancel_requested=1 THEN ? ELSE '[]' END,failure=CASE WHEN cancel_requested=1 THEN 'cancelled' ELSE NULL END WHERE id=? AND botKey=? AND input=? AND status='running' AND EXISTS(SELECT 1 FROM native_questions WHERE token=? AND recovering=1)",
        )
        .run(
          JSON.stringify([cancellationNotice]),
          offer.jobID,
          offer.botKey,
          offer.inputID,
          offer.token,
        );
      this.db
        .query(
          "UPDATE native_questions SET recovering=0,state='closed' WHERE token=?",
        )
        .run(offer.token);
    })();
  }

  /** Operator view: per-status totals for one bot namespace. */
  public queueCounts(botKey: string): Record<JobStatus, number> {
    const counts = { queued: 0, running: 0, responding: 0, done: 0, failed: 0 };

    for (const row of this.db
      .query<{ status: JobStatus; n: number }, [string]>(
        "SELECT status,COUNT(*) AS n FROM jobs WHERE botKey=? GROUP BY status",
      )
      .all(botKey)) {
      if (Object.hasOwn(counts, row.status)) {
        counts[row.status] = row.n;
      }
    }

    return counts;
  }

  /** Operator view: newest requests without prompt or reply text. */
  public recentJobs(botKey: string, limit: number) {
    return this.db
      .query<
        {
          id: number;
          status: JobStatus;
          channel: string;
          thread: string;
          user: string;
          failure: RequestFailure | null;
          deferDelivery: number;
        },
        [string, number]
      >(`SELECT id,status,channel,thread,user,failure,deferDelivery FROM jobs
      WHERE botKey=? ORDER BY id DESC LIMIT ?`)
      .all(botKey, limit);
  }

  public close() {
    this.db.close();
  }
}
