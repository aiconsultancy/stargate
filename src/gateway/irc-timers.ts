import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { FleetError, type TimerInput } from "../coordination/fleet/protocol";
import { conversationKey } from "./routing";
import type { Incoming } from "./store-types";

type Destination = { key: string; account: string; pin: string };

type Route = { captain: Destination; rear: Destination; channel: string };

type Alarm = {
  owner: string;
  route: string;
  wake: string;
  escalation: string;
  due: number;
  stage: number;
};

const minute = 60_000;

/** One ship-wide earliest deadline. Only set/cancel acknowledges a wake. */
export class IrcTimers {
  private readonly routes = new Map<string, Route>();

  public constructor(
    private readonly db: Database,
    private readonly jobs: { enqueue(input: Incoming): boolean },
  ) {
    db.run(`
      CREATE TABLE IF NOT EXISTS irc_timers (
        owner TEXT PRIMARY KEY, route TEXT NOT NULL, wake TEXT UNIQUE, escalation TEXT UNIQUE,
        due INTEGER NOT NULL, stage INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS irc_timer_events (
        event TEXT PRIMARY KEY, owner TEXT, route TEXT, rear INTEGER
      );
      CREATE TABLE IF NOT EXISTS irc_timer_calls (
        owner TEXT, call TEXT, PRIMARY KEY(owner,call)
      );
    `);
  }

  public register(route: Route) {
    this.routes.set(route.captain.key, route);
  }

  public change(
    owner: string,
    id: string,
    input: TimerInput,
    now = Date.now(),
  ) {
    const route = this.routes.get(owner);

    if (!route || input.note) {
      throw new FleetError(
        "An IRC check-in needs a configured captain and no note. Keep details in the session.",
      );
    }

    return this.db
      .transaction(() => {
        if (
          input.op !== "status" &&
          this.db
            .query("INSERT OR IGNORE INTO irc_timer_calls VALUES (?,?)")
            .run(owner, id).changes
        ) {
          const previous = this.alarm(owner);

          if (previous) {
            this.db
              .query(
                "UPDATE jobs SET status='done',deferDelivery=1 WHERE status='queued' AND eventId IN (?,?)",
              )
              .run(previous.wake, previous.escalation);
            this.db.query("DELETE FROM irc_timers WHERE owner=?").run(owner);
          }

          if (input.op === "set") {
            this.db
              .query("INSERT INTO irc_timers VALUES (?,?,?,?,?,0)")
              .run(
                owner,
                JSON.stringify(route),
                "stargate-checkin-" + randomUUID(),
                "stargate-checkin-" + randomUUID(),
                now + (input.minutes ?? 30) * minute,
              );
          }
        }

        const alarm = this.alarm(owner);

        return alarm && alarm.route === JSON.stringify(route)
          ? {
              state: ["scheduled", "awaiting acknowledgement", "escalated"][
                alarm.stage
              ],
              dueAt: alarm.due,
            }
          : { state: "off" };
      })
      .immediate();
  }

  private alarm(owner: string) {
    return this.db
      .query<Alarm, [string]>("SELECT * FROM irc_timers WHERE owner=?")
      .get(owner);
  }

  /** Release only when due. A future queued job would block a serial pin. */
  public releaseDue(key: string, now: number) {
    for (const [owner, route] of this.routes) {
      if (key === owner || key === route.rear.key) {
        this.release(owner, route, now);
      }
    }
  }

  private release(owner: string, route: Route, now: number) {
    const alarm = this.alarm(owner);

    if (
      !alarm ||
      alarm.stage >= 2 ||
      alarm.due > now ||
      alarm.route !== JSON.stringify(route)
    ) {
      return;
    }

    this.db
      .transaction(() => {
        const escalate = alarm.stage === 1;
        const target = escalate ? route.rear : route.captain;
        const eventId = escalate ? alarm.escalation : alarm.wake;

        const text = escalate
          ? `Check the missed check-in from ${route.captain.account}. Confirm current progress and unblock the captain. Never duplicate live work.`
          : "Your check-in is due. Inspect outstanding work, collect results and report progress here without private details. Call stargate_timer to set the next deadline or cancel when done. An unanswered reminder escalates in ten minutes.";

        if (
          !this.jobs.enqueue({
            eventId,
            botKey: target.key,
            conversation: conversationKey(target.key, route.channel, eventId),
            channel: route.channel,
            thread: eventId,
            user: target.account,
            text,
          })
        ) {
          throw new FleetError("Could not enqueue IRC check-in.");
        }

        this.db
          .query("INSERT INTO irc_timer_events VALUES (?,?,?,?)")
          .run(eventId, owner, alarm.route, Number(escalate));
        this.db
          .query("UPDATE irc_timers SET stage=stage+1,due=? WHERE owner=?")
          .run(now + 10 * minute, owner);
      })
      .immediate();
  }

  /** Let later work on joined channels through while this registration reconnects. */
  public defer(key: string, event: string, now = Date.now()) {
    this.db
      .query(
        "UPDATE jobs SET retry_at=? WHERE botKey=? AND eventId=? AND status IN ('queued','responding')",
      )
      .run(now + 3000, key, event);

    return true;
  }

  public allowed(key: string, event: string, channel: string, user: string) {
    const alarm = this.db
      .query<{ owner: string; route: string; rear: number }, [string]>(
        "SELECT * FROM irc_timer_events WHERE event=?",
      )
      .get(event);

    const route = alarm && this.routes.get(alarm.owner);

    if (
      !route ||
      alarm.route !== JSON.stringify(route) ||
      channel !== route.channel
    ) {
      return false;
    }

    const target = alarm.rear ? route.rear : route.captain;

    return target.key === key && user === target.account;
  }
}
