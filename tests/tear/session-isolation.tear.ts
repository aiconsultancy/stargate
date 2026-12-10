import { assert, choice, host, test } from "@anomaly/tear/mbt";
import { openStore } from "../../src/app/open-store";
import type { Store } from "../../src/gateway/store";
import type { Incoming } from "../../src/gateway/store-types";

type Act =
  | { Enqueue: { conv: number; bot: number; n: number } }
  | { Start: { bot: number } }
  | { Finish: { pick: number } }
  | { Hold: { session: number } }
  | { Follow: { conv: number; n: number } }
  | { Settle: { outcome: "accepted" | "uncertain" | "refused" } };

type Snap = {
  running: { conversation: string; pin: string | null }[];
  startedWhileHeld: number;
  uncertain: { eventId: string; requeued: boolean }[];
};

type Tracked = {
  id: number;
  botKey: string;
  conversation: string;
  pin: string | null;
};

type App = {
  store: Store;
  tracked: Tracked[];
  uncertain: string[];
  held: string[];
  startedWhileHeld: number;
};

const bots = ["bot0", "bot1"];
const conversations = ["conv0", "conv1"];
const sessions = ["session-conv0", "shared"];
const sharedPin = "shared";

function at(values: readonly string[], index: number) {
  const value = values[index];

  if (value === undefined) {
    throw new Error(`no entry at ${index}`);
  }

  return value;
}

function sessionOf(conversation: string) {
  return `session-${conversation}`;
}

function incoming(
  eventId: string,
  botKey: string,
  conversation: string,
  text: string,
): Incoming {
  const index = conversation.slice(4);

  return {
    eventId,
    botKey,
    conversation,
    channel: `C${index}`,
    thread: `t${index}`,
    user: "U1",
    text,
  };
}

function runningTracked(app: App) {
  return app.tracked.filter(
    (job) => app.store.jobStatus(job.botKey, job.id) === "running",
  );
}

const sessionModel = host<App, Act, void, Snap>({
  open() {
    const store = openStore(":memory:");

    for (const conversation of conversations) {
      store.saveSession(conversation, sessionOf(conversation));
    }

    return {
      store,
      tracked: [],
      uncertain: [],
      held: [],
      startedWhileHeld: 0,
    };
  },
  act(app, action, ctx) {
    if ("Enqueue" in action) {
      const { conv, bot, n } = action.Enqueue;
      const conversation = at(conversations, conv);
      const botKey = at(bots, bot);
      const text = `ask ${n}`;

      if (!app.store.enqueue(incoming(`ev${n}`, botKey, conversation, text))) {
        return;
      }

      const job = app.store.jobByEvent(botKey, `ev${n}`);

      if (job) {
        app.tracked.push({ id: job.id, botKey, conversation, pin: null });
      }

      return;
    }

    if ("Start" in action) {
      const botKey = at(bots, action.Start.bot);

      const pin =
        ctx.bug === "allow-overlap-pinned-session" ? undefined : sharedPin;

      const job = app.store.ready(
        botKey,
        Number.MAX_SAFE_INTEGER,
        4,
        false,
        false,
        pin,
      )[0];

      if (!job || !app.store.running(job.id, undefined, pin)) {
        return;
      }

      app.store.saveInput(
        botKey,
        job.id,
        `input-${job.id}`,
        sessionOf(job.conversation),
      );

      const sessionKey = pin ?? sessionOf(job.conversation);

      if (app.held.includes(sessionKey)) {
        app.startedWhileHeld++;
      }

      const tracked = app.tracked.find((item) => item.id === job.id);

      if (tracked) {
        tracked.pin = sharedPin;
      }

      return;
    }

    if ("Finish" in action) {
      const running = runningTracked(app);
      const job = running[action.Finish.pick % Math.max(running.length, 1)];

      if (!job) {
        return;
      }

      app.store.respond(job.id, [`reply ${job.conversation} ${job.id}`]);
      app.store.finish(job.id, "done");

      return;
    }

    if ("Hold" in action) {
      const session = at(sessions, action.Hold.session);

      app.store.holdCompaction(session);
      app.held.push(session);

      return;
    }

    if ("Follow" in action) {
      const { conv, n } = action.Follow;
      const conversation = at(conversations, conv);

      const owner = runningTracked(app).find(
        (job) => job.conversation === conversation && job.botKey === bots[0],
      );

      if (!owner) {
        return;
      }

      const input = incoming(
        `fu${n}`,
        at(bots, 0),
        conversation,
        `follow ${n}`,
      );

      app.store.threadFollowUps.admitFollowUp(input, sessionOf(conversation));

      return;
    }

    const pending = app.store.threadFollowUps
      .followUps(at(bots, 0))
      .find((receipt) => receipt.state === "pending");

    if (!pending) {
      return;
    }

    const { outcome } = action.Settle;

    if (outcome === "uncertain") {
      app.store.threadFollowUps.settleFollowUp(pending, "uncertain");
      app.uncertain.push(pending.eventId);

      if (ctx.bug === "requeue-uncertain-followup") {
        const copy: Incoming = {
          ...(JSON.parse(pending.payload) as Incoming),
          eventId: `${pending.eventId}-retry`,
        };

        app.store.enqueue(copy);
      }

      return;
    }

    app.store.threadFollowUps.settleFollowUp(
      pending,
      outcome === "accepted" ? "accepted" : "queued",
    );

    if (outcome === "refused") {
      const job = app.store.jobByEvent(at(bots, 0), pending.eventId);

      if (job) {
        app.tracked.push({
          id: job.id,
          botKey: at(bots, 0),
          conversation: job.conversation,
          pin: null,
        });
      }
    }
  },
  observe(app) {
    return {
      running: runningTracked(app).map((job) => ({
        conversation: job.conversation,
        pin: job.pin,
      })),
      startedWhileHeld: app.startedWhileHeld,
      uncertain: app.uncertain.map((eventId) => ({
        eventId,
        requeued: [eventId, `${eventId}-retry`].some(
          (id) => app.store.jobByEvent(at(bots, 0), id) !== null,
        ),
      })),
    };
  },
  close(app) {
    app.store.close();
  },
});

export default test<Act, undefined, { sessions: typeof sessionModel }>({
  id: "session-isolation",
  description:
    "One running turn per conversation and pinned session; uncertain steers are never requeued; holds block admission only",
  maxSteps: 20,
  concurrency: 3,
  bug: "allow-overlap-pinned-session",
  hosts: { sessions: sessionModel },
  choices: () => [
    choice({ Enqueue: { conv: 0, bot: 0, n: 0 } }),
    choice({ Enqueue: { conv: 0, bot: 1, n: 1 } }),
    choice({ Enqueue: { conv: 1, bot: 0, n: 2 } }),
    choice({ Enqueue: { conv: 1, bot: 1, n: 3 } }),
    choice({ Enqueue: { conv: 0, bot: 0, n: 4 } }),
    choice({ Enqueue: { conv: 1, bot: 1, n: 5 } }),
    choice({ Start: { bot: 0 } }, 3),
    choice({ Start: { bot: 1 } }, 3),
    choice({ Finish: { pick: 0 } }, 2),
    choice({ Hold: { session: 0 } }),
    choice({ Hold: { session: 1 } }),
    choice({ Follow: { conv: 0, n: 6 } }, 2),
    choice({ Follow: { conv: 1, n: 7 } }),
    choice({ Settle: { outcome: "accepted" } }),
    choice({ Settle: { outcome: "uncertain" } }, 2),
    choice({ Settle: { outcome: "refused" } }),
  ],
  act(w, action) {
    w.hosts.sessions.send(action);
  },
  check(w) {
    const snap = w.snapshots.sessions;

    for (const conversation of conversations) {
      const count = snap.running.filter(
        (job) => job.conversation === conversation,
      ).length;

      assert(
        count <= 1,
        "overlap-conversation",
        `${count} running turns in ${conversation}`,
      );
    }

    const shared = snap.running.filter((job) => job.pin === sharedPin).length;

    assert(
      shared <= 1,
      "allow-overlap-pinned-session",
      `${shared} running turns share the pinned session`,
    );
    assert(
      snap.startedWhileHeld === 0,
      "started-while-held",
      "a turn started while its session was held",
    );

    for (const followUp of snap.uncertain) {
      assert(
        !followUp.requeued,
        "requeue-uncertain-followup",
        `uncertain steer ${followUp.eventId} was requeued as a turn`,
      );
    }
  },
});
