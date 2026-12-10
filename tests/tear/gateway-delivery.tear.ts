import { rmSync } from "node:fs";
import { join } from "node:path";
import pino, { type Logger } from "pino";
import { assert, choice, host, test, type HostCtx } from "@anomaly/tear/mbt";
import type { AgentBackend } from "../../src/backends/backend";
import { openStore } from "../../src/app/open-store";
import type { TransportDelivery } from "../../src/gateway/ports";
import type { Store } from "../../src/gateway/store";
import {
  handleSlackRequest,
  type SocketRequest,
} from "../../src/transports/slack/slack";
import { bot, event, identity } from "../fixtures";
import { SlackGateway } from "../slack-gateway-fixture";

type Act =
  | { Deliver: { slot: number } }
  | { Intake: { open: boolean } }
  | { Post: { fail: boolean } }
  | { Work: { slot: number } }
  | { Finish: { slot: number } }
  | { Stop: { slot: number } }
  | { Crash: { slot: number } };

type Snap = {
  errors: string[];
  acks: { eventId: string; rowExists: boolean }[];
  prompts: Record<string, number>;
  cancelledWhileQueued: string[];
};

// One gateway generation: a process from before a crash must not reach the
// Store, the agent or Slack once a later generation exists.
type Generation = {
  alive: { current: boolean };
  controller: AbortController;
  store: Store;
  gateway: SlackGateway;
  log: Logger;
};

type App = {
  path: string;
  generation: Generation;
  sessions: { count: number };
  errors: string[];
  intakeOpen: boolean;
  postFails: boolean;
  acks: { eventId: string; rowExists: boolean }[];
  prompts: Record<string, number>;
  cancelledWhileQueued: string[];
  gates: Map<string, PromiseWithResolvers<void>>;
  inFlight: Map<number, { run: Promise<unknown>; slot: string }>;
  starts: Map<string, PromiseWithResolvers<void>>;
};

const slots = [0, 1, 2];

function slotTs(slot: number) {
  return `${slot + 1}.000`;
}

function slotEvent(slot: number) {
  return `C123:${slotTs(slot)}`;
}

function slotOfText(text: string) {
  return text.match(/ask (\d+)/)?.[1] ?? "?";
}

function openGeneration(app: App): Generation {
  const alive = { current: true };
  const store = openStore(app.path);

  const log = pino(
    { level: "error" },
    {
      write(line: string) {
        if (alive.current) {
          app.errors.push(JSON.parse(line).msg);
        }
      },
    },
  );

  const backend: AgentBackend = {
    async createSession() {
      return `session-${++app.sessions.count}`;
    },
    async prompt(_session, text) {
      if (!alive.current) {
        throw new Error("stale generation");
      }

      const slot = slotOfText(text);
      app.prompts[slot] = (app.prompts[slot] ?? 0) + 1;
      const gate = Promise.withResolvers<void>();
      app.gates.set(slot, gate);
      app.starts.get(slot)?.resolve();
      await gate.promise;

      return `answer ${slot}`;
    },
    async close() {},
  };

  const slack: TransportDelivery = {
    async post() {
      if (!alive.current) {
        throw new Error("stale generation");
      }

      if (app.postFails) {
        throw new Error("slack send failed");
      }
    },
  };

  const gateway = new SlackGateway(bot(), identity, store, backend, slack, log);

  return { alive, controller: new AbortController(), store, gateway, log };
}

const gatewayHost = host<App, Act, void, Snap>({
  open(ctx: HostCtx) {
    const path = join(ctx.dataDir, "gateway.sqlite");

    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(path + suffix, { force: true });
    }

    const app: App = {
      path,
      generation: undefined as unknown as Generation,
      sessions: { count: 0 },
      errors: [],
      intakeOpen: true,
      postFails: false,
      acks: [],
      prompts: {},
      cancelledWhileQueued: [],
      gates: new Map(),
      inFlight: new Map(),
      starts: new Map(),
    };

    app.generation = openGeneration(app);

    return app;
  },
  act: (app, action, ctx) => perform(app, action, ctx),
  round: (app, actions, ctx) =>
    Promise.all(actions.map((action) => perform(app, action, ctx))),
  observe(app) {
    return {
      errors: app.errors,
      acks: app.acks,
      prompts: app.prompts,
      cancelledWhileQueued: app.cancelledWhileQueued,
    };
  },
  close(app) {
    app.generation.alive.current = false;
    app.generation.controller.abort();
    app.generation.store.close();
  },
});

async function perform(app: App, action: Act, ctx: HostCtx) {
  const gen = app.generation;
  const { store, gateway } = gen;

  if ("Deliver" in action) {
    const { slot } = action.Deliver;
    const eventId = slotEvent(slot);
    const body = event(`<@UBOT> ask ${slot}`, slotTs(slot));
    const open = () => app.intakeOpen;

    const request: SocketRequest = {
      type: "events_api",
      body,
      ack: async () => {
        app.acks.push({
          eventId,
          rowExists: store.jobByEvent(gateway.key, eventId) !== null,
        });
      },
    };

    if (ctx.bug === "ack-before-persist") {
      await request.ack();
      await gateway.receive(body, open);

      return;
    }

    await handleSlackRequest(
      request,
      (intake) => gateway.receive(intake, open),
      gen.log,
      undefined,
      open,
    );

    return;
  }

  if ("Intake" in action) {
    app.intakeOpen = action.Intake.open;

    return;
  }

  if ("Post" in action) {
    app.postFails = action.Post.fail;

    return;
  }

  if ("Work" in action) {
    const ready = store.ready(gateway.key, Number.MAX_SAFE_INTEGER, 8);
    const free = ready.filter((item) => !app.inFlight.has(item.id));
    const job = free.find((item) => item.status === "responding") ?? free[0];

    if (!job) {
      return;
    }

    if (ctx.bug === "rerun-on-delivery-retry" && job.status === "responding") {
      const slot = slotOfText(job.text);
      app.prompts[slot] = (app.prompts[slot] ?? 0) + 1;
    }

    const slot = slotOfText(job.text);
    const started = Promise.withResolvers<void>();
    app.starts.set(slot, started);

    const run = gateway
      .process(job, app.generation.controller.signal)
      .catch(() => {});

    app.inFlight.set(job.id, { run, slot });
    void run.finally(() => {
      if (app.inFlight.get(job.id)?.run === run) {
        app.inFlight.delete(job.id);
      }
    });
    await Promise.race([run, started.promise]);

    return;
  }

  if ("Finish" in action) {
    // Only turns already waiting at the agent can finish; a turn that has not
    // Reached the agent yet is left running.
    const gated = [...app.inFlight.values()].filter((item) =>
      app.gates.has(item.slot),
    );

    for (const gate of app.gates.values()) {
      gate.resolve();
    }

    app.gates.clear();
    await Promise.all(gated.map((item) => item.run));

    return;
  }

  if ("Stop" in action) {
    const job = store.jobByEvent(gateway.key, slotEvent(action.Stop.slot));

    if (!job) {
      return;
    }

    if (job.status === "queued") {
      app.cancelledWhileQueued.push(String(action.Stop.slot));
    }

    gateway.stopTurn(job.conversation, job.thread);

    return;
  }

  // Crash: the running generation dies with its process; its in-flight turns
  // Can no longer reach the store, the agent or Slack.
  const old = app.generation;
  old.alive.current = false;
  old.controller.abort();
  old.store.close();
  app.gates.clear();
  app.inFlight.clear();
  app.generation = openGeneration(app);
  app.generation.store.recover(app.generation.gateway.key);
}

export default test<Act, undefined, { gateway: typeof gatewayHost }>({
  id: "gateway-delivery",
  description:
    "Slack intake persists before ACK; redelivery, delivery retry and crash recovery never rerun the agent",
  maxSteps: 20,
  concurrency: 3,
  bug: "ack-before-persist",
  hosts: { gateway: gatewayHost },
  choices: () => [
    ...slots.map((slot) => choice({ Deliver: { slot } }, 3)),
    choice({ Intake: { open: false } }),
    choice({ Intake: { open: true } }, 3),
    choice({ Post: { fail: true } }),
    choice({ Post: { fail: false } }, 2),
    choice({ Work: { slot: 0 } }, 4),
    choice({ Finish: { slot: 0 } }, 3),
    ...slots.map((slot) => choice({ Stop: { slot } })),
    choice({ Crash: { slot: 0 } }),
  ],
  act(w, action) {
    w.hosts.gateway.send(action);
  },
  check(w) {
    const snap = w.snapshots.gateway;

    assert(snap.errors.length === 0, "intake-error", snap.errors.join("\n"));

    for (const ack of snap.acks) {
      assert(
        ack.rowExists,
        "ack-before-persist",
        `ACK for ${ack.eventId} before its job row existed`,
      );
    }

    for (const [slot, count] of Object.entries(snap.prompts)) {
      assert(
        count <= 1,
        "rerun-on-delivery-retry",
        `agent prompt ${slot} ran ${count} times`,
      );
    }

    for (const slot of snap.cancelledWhileQueued) {
      assert(
        snap.prompts[slot] === undefined,
        "cancelled-queued-ran",
        `job ${slot} was stopped while queued but reached the agent`,
      );
    }
  },
});
