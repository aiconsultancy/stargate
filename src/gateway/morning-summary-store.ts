import type { Database } from "bun:sqlite";
import type { Incoming } from "./store-types";

export class MorningSummaryRecords {
  public constructor(private readonly db: Database) {}

  /** Bind the destination and the source job in the same transaction. */
  public admit(
    job: Pick<Incoming, "botKey" | "eventId">,
    binding: string,
    expiresAt: number,
    enqueue: () => boolean,
  ) {
    this.db.transaction(() => {
      if (enqueue()) {
        this.db
          .query("DELETE FROM morning_summary_mirrors WHERE expiresAt<=?")
          .run(expiresAt - 24 * 60 * 60_000);
        this.db
          .query(`INSERT INTO morning_summary_mirrors(botKey,eventId,binding,expiresAt)
            VALUES(?,?,?,?)`)
          .run(job.botKey, job.eventId, binding, expiresAt);
      }
    })();
  }

  public ready(botKey: string, binding: string, now: number) {
    return this.db
      .query<
        {
          eventId: string;
          user: string;
          channel: string;
          response: string;
          nextAttempt: number;
        },
        [string, string, number, number]
      >(`SELECT j.eventId,j.user,j.channel,j.response,m.nextAttempt
        FROM morning_summary_mirrors m JOIN jobs j USING(botKey,eventId)
        WHERE m.botKey=? AND m.binding=? AND m.expiresAt>? AND m.nextAttempt<=?
          AND m.state='pending' AND j.status='done' AND j.failure IS NULL
          AND j.response IS NOT NULL AND j.sent>0 ORDER BY j.id LIMIT 1`)
      .get(botKey, binding, now, now);
  }

  /** A crash after this write leaves an uncertain send held. */
  public claim(botKey: string, eventId: string) {
    return (
      this.db
        .query(`UPDATE morning_summary_mirrors SET state='sending'
        WHERE botKey=? AND eventId=? AND state='pending'`)
        .run(botKey, eventId).changes === 1
    );
  }

  public complete(
    botKey: string,
    eventId: string,
    state: "sent" | "refused" | "uncertain" | "pending",
    nextAttempt = 0,
  ) {
    this.db
      .query(`UPDATE morning_summary_mirrors SET state=?,nextAttempt=?
        WHERE botKey=? AND eventId=? AND state='sending'`)
      .run(state, nextAttempt, botKey, eventId);
  }
}
