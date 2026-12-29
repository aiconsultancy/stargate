import type { Database } from "bun:sqlite";
import { pendingJobs, unfinishedJobs } from "./job-status";
import { type StoredJob, decodeStoredJob } from "./row-codec";
import type { Incoming, Job } from "./store-types";

export class QueueAdmission {
  public constructor(private readonly db: Database) {}

  /** One initial briefing per placement, across changes to its routing registration. */
  public enqueueInitialBriefing(
    input: Incoming,
    enqueue: () => boolean,
  ): boolean {
    return this.db
      .transaction(() => {
        const existing = this.db
          .query<{ id: number }, [string]>(
            "SELECT id FROM jobs WHERE eventId=? AND eventId GLOB 'stargate-initial-briefing-*' ORDER BY id LIMIT 1",
          )
          .get(input.eventId);

        if (!existing) {
          return enqueue();
        }

        return this.routeInitialBriefing(existing.id, input);
      })
      .immediate();
  }

  public refreshInitialBriefingRoutes(
    botKey: string,
    channel: string,
    user: string,
    conversation: (eventId: string) => string,
  ) {
    const jobs = this.db
      .query<
        { id: number; eventId: string },
        [string, string, string]
      >(`SELECT id,eventId FROM jobs
        WHERE botKey=? AND eventId GLOB 'stargate-initial-briefing-*'
          AND (channel<>? OR user<>?) AND status IN ('queued','running') AND started=0`)
      .all(botKey, channel, user);

    for (const { id, eventId } of jobs) {
      this.routeInitialBriefing(
        id,
        { botKey, channel, conversation: conversation(eventId), user },
        true,
      );
    }
  }

  private routeInitialBriefing(
    id: number,
    input: Pick<Incoming, "botKey" | "channel" | "conversation" | "user">,
    startup = false,
  ) {
    return (
      this.db
        .query(`UPDATE OR IGNORE jobs
      SET botKey=$botKey,channel=$channel,conversation=$conversation,user=$user,status='queued'
      WHERE id=$id AND started=0 AND input IS NULL AND cancel_requested=0
        AND (status='queued' OR (status='running' AND ($startup=1 OR botKey<>$botKey)))
        AND (botKey<>$botKey OR channel<>$channel OR conversation<>$conversation OR user<>$user)`)
        .run({
          $id: id,
          $botKey: input.botKey,
          $channel: input.channel,
          $conversation: input.conversation,
          $user: input.user,
          $startup: startup ? 1 : 0,
        }).changes > 0
    );
  }

  public recoverInitialBriefings(botKey: string) {
    // The durable start marker is written before any initial prompt submission.
    this.db
      .query(`UPDATE jobs SET status='queued'
      WHERE botKey=? AND eventId GLOB 'stargate-initial-briefing-*' AND status='running'
        AND started=0 AND input IS NULL AND cancel_requested=0`)
      .run(botKey);
  }

  public ready(
    botKey: string,
    now: number,
    limit: number,
    serial = false,
    holdQueued = false,
    pinnedSession?: string,
  ): Job[] {
    return this.db
      .query<StoredJob, (string | number | null)[]>(`SELECT j.* FROM jobs j
      LEFT JOIN compaction_holds held ON held.session_id=COALESCE(
        ?, (SELECT session_id FROM sessions WHERE conversation=j.conversation)
      )
      WHERE botKey = ? AND status IN ('queued','responding') AND retry_at <= ?
      ${holdQueued ? "AND status='responding'" : ""}
      AND (j.status!='queued' OR (held.session_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM jobs active WHERE active.status='running' AND active.pinned_session=?
      )))
      AND NOT EXISTS (SELECT 1 FROM jobs earlier
        WHERE earlier.conversation=j.conversation AND earlier.id < j.id
         AND earlier.status IN (${unfinishedJobs})
         -- Held queued jobs cannot hold back a later saved reply.
         AND NOT (${holdQueued ? "1" : "held.session_id IS NOT NULL"}
           AND j.status='responding' AND earlier.status='queued')
         AND NOT (j.notification_context IS NULL AND earlier.status='queued'
           AND earlier.notification_held=1 AND (earlier.retry_at>? OR j.status='responding')))
      AND NOT (j.notification_held=1 AND EXISTS (SELECT 1 FROM jobs later
        WHERE later.conversation=j.conversation AND later.id>j.id
        AND later.status IN ('running','responding')))
      ${
        serial
          ? `AND (j.status!='queued' OR NOT EXISTS
        (SELECT 1 FROM jobs pending WHERE pending.botKey=j.botKey
        AND pending.id<j.id AND pending.status IN (${pendingJobs})
        AND NOT (j.notification_context IS NULL AND pending.status='queued'
          AND (pending.notification_held=1 OR pending.eventId GLOB 'stargate-checkin-*'
            OR pending.eventId GLOB 'stargate-initial-briefing-*')
          AND pending.retry_at>?)))`
          : ""
      }
      ORDER BY id LIMIT ?`)
      .all(
        pinnedSession ?? null,
        botKey,
        now,
        pinnedSession ?? null,
        now,
        ...(serial ? [now] : []),
        limit,
      )
      .map((item) => decodeStoredJob(item));
  }

  /** Hold native intake without changing delivery or replaying submitted input. */
  public holdCompaction(session: string, unsubmittedJob?: number) {
    return this.db.transaction(() => {
      const recorded =
        this.db
          .query(
            "INSERT OR IGNORE INTO compaction_holds (session_id) VALUES (?)",
          )
          .run(session).changes > 0;

      const requeued =
        unsubmittedJob !== undefined &&
        this.db
          .query(`UPDATE jobs SET status='queued',started=0
            WHERE id=? AND status='running' AND cancel_requested=0 AND input IS NULL`)
          .run(unsubmittedJob).changes > 0;

      return { recorded, requeued };
    })();
  }

  /** A failed preflight cannot requeue submitted input or rewind a reply. */
  public deferUnsubmitted(
    id: number,
    now: number,
    expected: "queued" | "running",
    maxAttempts: number | null = 7,
  ) {
    return (
      this.db
        .query(`UPDATE jobs SET status='queued',attempts=attempts+1,retry_at=$now
      WHERE id=$id AND status=$expected AND started=0 AND input IS NULL AND cancel_requested=0
        AND ($maxAttempts IS NULL OR attempts<$maxAttempts)`)
        .run({
          $now: now,
          $id: id,
          $expected: expected,
          $maxAttempts: maxAttempts,
        }).changes > 0
    );
  }

  public running(
    id: number,
    expectedText?: string,
    pinnedSession?: string,
    route?: Pick<Incoming, "botKey" | "conversation">,
  ) {
    // IRC and Teams can have different registration keys for one native pin.
    // Admit only one turn at a time so a compaction hold wins before the next.
    return (
      this.db
        .query(
          `UPDATE jobs SET status='running',notification_held=0,pinned_session=$pin
           WHERE id=$id AND status='queued' AND cancel_requested=0
             AND ($expected IS NULL OR text=$expected) AND ($botKey IS NULL OR botKey=$botKey)
             AND ($conversation IS NULL OR conversation=$conversation)
             AND NOT EXISTS (SELECT 1 FROM jobs active
               WHERE active.status='running' AND active.pinned_session=$pin)
             AND NOT EXISTS (SELECT 1 FROM compaction_holds h WHERE h.session_id=COALESCE(
               $pin, (SELECT session_id FROM sessions WHERE sessions.conversation=jobs.conversation)
             ))`,
        )
        .run({
          $id: id,
          $expected: expectedText ?? null,
          $pin: pinnedSession ?? null,
          $botKey: route?.botKey ?? null,
          $conversation: route?.conversation ?? null,
        }).changes > 0
    );
  }
}
