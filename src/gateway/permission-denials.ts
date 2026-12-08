import type { Database } from "bun:sqlite";

const denialWindowMs = 30_000;
const denialRetentionMs = 24 * 60 * 60 * 1000;

export class PermissionDenials {
  public constructor(private readonly db: Database) {}

  public has(botKey: string, eventId: string): boolean {
    return (
      this.db
        .query(
          "SELECT 1 FROM permission_denials WHERE botKey=? AND eventId=? AND at>=?",
        )
        .get(botKey, eventId, Date.now() - denialRetentionMs) !== null
    );
  }

  /** Skip a repeated lookup when a confirmed sender already has a denial. */
  public coolingDown(botKey: string, user: string) {
    return (
      this.db
        .query(
          "SELECT 1 FROM permission_denials WHERE botKey=? AND user=? AND at>? LIMIT 1",
        )
        .get(botKey, user, Date.now() - denialWindowMs) !== null
    );
  }

  /** Claim one denial per addressed human every 30 seconds. */
  public claim(botKey: string, eventId: string, user: string): boolean {
    const at = Date.now();

    return this.db
      .transaction(() => {
        this.db
          .query("DELETE FROM permission_denials WHERE at < ?")
          .run(at - denialRetentionMs);

        return (
          this.db
            .query(
              `INSERT OR IGNORE INTO permission_denials (botKey,eventId,user,at)
         SELECT $botKey,$eventId,$user,$at WHERE NOT EXISTS (
           SELECT 1 FROM jobs WHERE botKey=$botKey AND eventId=$eventId
         ) AND NOT EXISTS (
           SELECT 1 FROM permission_denials WHERE botKey=$botKey AND user=$user AND at>$start
         )`,
            )
            .run({
              $botKey: botKey,
              $eventId: eventId,
              $user: user,
              $at: at,
              $start: at - denialWindowMs,
            }).changes > 0
        );
      })
      .immediate();
  }
}
