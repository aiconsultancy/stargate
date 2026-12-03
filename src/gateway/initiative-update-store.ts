import type { Database } from "bun:sqlite";

type Update = {
  initiativeId: string;
  reportDate: string;
  windowStart: string;
  windowEnd: string;
};

type Pending = Update & { nextAttempt: number };

export class InitiativeUpdateRecords {
  public constructor(private readonly db: Database) {}

  public start(stream: string, previous: number) {
    this.db
      .query("INSERT OR IGNORE INTO initiative_update_schedules VALUES (?, ?)")
      .run(stream, previous);
  }

  public checkedThrough(stream: string): number {
    const record = this.db
      .query<{ through: number }, [string]>(
        "SELECT through FROM initiative_update_schedules WHERE stream=?",
      )
      .get(stream);

    if (!record) {
      throw new Error("Initiative update schedule is missing");
    }

    return record.through;
  }

  public checked(stream: string, time: number, items: readonly Update[]) {
    this.db.transaction(() => {
      const advance = this.db
        .query(
          "UPDATE initiative_update_schedules SET through=? WHERE stream=? AND through<?",
        )
        .run(time, stream, time);

      if (advance.changes === 0) {
        return;
      }

      const add = this.db.query(
        "INSERT INTO initiative_update_outbox (stream,initiativeId,reportDate,windowStart,windowEnd) VALUES (?,?,?,?,?)",
      );

      for (const {
        initiativeId,
        reportDate,
        windowStart,
        windowEnd,
      } of items) {
        add.run(stream, initiativeId, reportDate, windowStart, windowEnd);
      }
    })();
  }

  public ready(stream: string, now: number) {
    return this.db
      .query<
        Pending,
        [string, number]
      >(`SELECT initiativeId,reportDate,windowStart,windowEnd,nextAttempt
      FROM initiative_update_outbox WHERE stream=? AND nextAttempt<=?
      ORDER BY nextAttempt,reportDate,initiativeId LIMIT 1`)
      .get(stream, now);
  }

  public retry(
    stream: string,
    { initiativeId, reportDate }: Pending,
    time: number,
  ) {
    this.db
      .query(
        "UPDATE initiative_update_outbox SET nextAttempt=? WHERE stream=? AND initiativeId=? AND reportDate=?",
      )
      .run(time, stream, initiativeId, reportDate);
  }

  public remove(stream: string, { initiativeId, reportDate }: Pending) {
    this.db
      .query(
        "DELETE FROM initiative_update_outbox WHERE stream=? AND initiativeId=? AND reportDate=?",
      )
      .run(stream, initiativeId, reportDate);
  }
}
