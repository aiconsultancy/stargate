import pino, { type Logger } from "pino";
import { assert, choice, host, test } from "@anomaly/tear/mbt";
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

type App = {
  store: Store;
  gateway: SlackGateway;
  log: Logger;
  intakeOpen: boolean;
  postFails: boolean;
  errors: string[];
  acks: { eventId: string; rowExists: boolean }[];
  prompts: Record<string, number>;
  cancelledWhileQueued: string[];
  gates: PromiseWithResolvers<void>[];
  inFlight: Promise<unknown>[];
  promptStarted?: PromiseWithResolvers<void>;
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

const gatewayHost = host<App, Act, void, Snap>({
  open() {
    const store = openStore(":memory:");
    const sessions = { count: 0 };

    const app: App = {
      store,
      gateway: undefined as unknown as SlackGateway,
      log: pino(
        { level: "error" },
        {
          write(line: string) {
            app.errors.push(JSON.parse(line).msg);
          },
        },
      ),
      intakeOpen: true,
      postFails: false,
      errors: [],
      acks: [],
      prompts: {},
      cancelledWhileQueued: [],
      gates: [],
      inFlight: [],
    };

    const backend: AgentBackend = {
      async createSession() {
        return `session-${++sessions.count}`;
      },
      async prompt(_session, text) {
        const slot = slotOfText(text);
        app.prompts[slot] = (app.prompts[slot] ?? 0) + 1;
        const gate = Promise.withResolvers<void>();
        app.gates.push(gate);
        app.promptStarted?.resolve();
        await gate.promise;

        return `answer ${slot}`;
      },
      async close() {},
    };

    const slack: TransportDelivery = {
      async post() {
        if (app.postFails) {
          throw new Error("slack send failed");
        }
      },
    };

    app.gateway = new SlackGateway(
      bot(),
      identity,
      store,
      backend,
      slack,
      app.log,
    );

    return app;
  },
  async act(app, action, ctx) {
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
            rowExists: app.store.jobByEvent(app.gateway.key, eventId) !== null,
          });
        },
      };

      if (ctx.bug === "ack-before-persist") {
        await request.ack();
        await app.gateway.receive(body, open);

        return;
      }

      await handleSlackRequest(
        request,
        (intake) => app.gateway.receive(intake, open),
        app.log,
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
      const ready = app.store.ready(
        app.gateway.key,
        Number.MAX_SAFE_INTEGER,
        8,
      );

      const job =
        ready.find((item) => item.status === "responding") ?? ready[0];

      if (!job) {
        return;
      }

      if (
        ctx.bug === "rerun-on-delivery-retry" &&
        job.status === "responding"
      ) {
        const slot = slotOfText(job.text);
        app.prompts[slot] = (app.prompts[slot] ?? 0) + 1;
      }

      const started = Promise.withResolvers<void>();
      app.promptStarted = started;
      const run = app.gateway.process(job, new AbortController().signal);
      app.inFlight.push(run.catch(() => {}));
      await Promise.race([run, started.promise]);

      return;
    }

    if ("Finish" in action) {
      const gates = app.gates.splice(0);
      const runs = app.inFlight.splice(0);

      for (const gate of gates) {
        gate.resolve();
      }

      await Promise.all(runs);

      return;
    }

    if ("Stop" in action) {
      const job = app.store.jobByEvent(
        app.gateway.key,
        slotEvent(action.Stop.slot),
      );

      if (!job) {
        return;
      }

      if (job.status === "queued") {
        app.cancelledWhileQueued.push(String(action.Stop.slot));
      }

      app.gateway.stopTurn(job.conversation, job.thread);

      return;
    }

    app.store.recover(app.gateway.key);
    app.gates.length = 0;
    app.inFlight.length = 0;
  },
  observe(app) {
    return {
      errors: app.errors,
      acks: app.acks,
      prompts: app.prompts,
      cancelledWhileQueued: app.cancelledWhileQueued,
    };
  },
  close(app) {
    app.store.close();
  },
});

export default test<Act, undefined, { gateway: typeof gatewayHost }>({
  id: "gateway-delivery",
  description:
    "Slack intake persists before ACK; redelivery, delivery retry and crash recovery never rerun the agent",
  maxSteps: 20,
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
