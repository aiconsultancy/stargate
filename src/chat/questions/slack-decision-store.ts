import type { Database } from "bun:sqlite";

export type SlackDecisionMessage = {
  botKey: string;
  channel: string;
  thread: string;
  message: string;
  user: string;
  decision: string;
  messageText: string;
  version: number;
  checkAfter: number;
};

export class SlackDecisionRecords {
  public constructor(private readonly db: Database) {}

  public save(binding: SlackDecisionMessage) {
    const {
      botKey,
      channel,
      thread,
      message,
      user,
      decision,
      messageText,
      version,
      checkAfter,
    } = binding;

    this.db
      .query(`INSERT INTO slack_decision_questions
      (botKey, channel, thread, message, user, decision, messageText, version, checkAfter)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (botKey, channel, message) DO UPDATE SET version=excluded.version, checkAfter=excluded.checkAfter`)
      .run(
        botKey,
        channel,
        thread,
        message,
        user,
        decision,
        messageText,
        version,
        checkAfter,
      );
  }

  public find(botKey: string, channel: string, message: string) {
    return this.db
      .query<SlackDecisionMessage, [string, string, string]>(
        "SELECT * FROM slack_decision_questions WHERE botKey=? AND channel=? AND message=?",
      )
      .get(botKey, channel, message);
  }

  public due(botKey: string, now: number) {
    return this.db
      .query<SlackDecisionMessage, [string, number]>(
        "SELECT * FROM slack_decision_questions WHERE botKey=? AND checkAfter<=? ORDER BY checkAfter LIMIT 16",
      )
      .all(botKey, now);
  }

  public forget({ botKey, channel, message }: SlackDecisionMessage) {
    this.db
      .query(
        "DELETE FROM slack_decision_questions WHERE botKey=? AND channel=? AND message=?",
      )
      .run(botKey, channel, message);
  }
}
