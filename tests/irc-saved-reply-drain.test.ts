import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import pino from "pino";
import type { AgentBackend } from "../src/backends/backend";
import type { DrainControl } from "../src/automation/maintenance/maintenance-drain";
import { ircSchema } from "../src/config";
import { Gateway } from "../src/gateway/gateway";
import { IrcShip } from "../src/transports/irc/ship";
import { openStore } from "../src/app/open-store";
import { FakeIrcServer, until } from "./irc-fixture";
import { fixtureRoot } from "./fixture-root";

const cleanup: (() => unknown)[] = [];
const timeout = { timeout: 20_000 };

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

const blocked = [
  "#blocked1",
  "#blocked2",
  "#blocked3",
  "#blocked4",
  "#blocked5",
  "#blocked6",
];

type Roster = { humanAccounts: string[]; agentAccounts: string[] };

type Options = {
  /** Standard channel mode instead of nick-mention. */
  standard?: boolean;
  /** Managed IRC with the real grant cache and this reader. */
  grants?: () => Promise<Roster | undefined>;
};

/** A captain with saved replies, its gateway polling before IRC starts. */
async function world(hold?: { value: boolean }, options: Options = {}) {
  // Mutable: a test can close a channel before a reconnect.
  const inviteOnly = [...blocked];

  const fake = new FakeIrcServer({
    accounts: { galactica: "captain-pass", jack: "jack-pass" },
    inviteOnly,
  }).start();

  cleanup.push(() => fake.stop());
  const directory = await mkdtemp(join(fixtureRoot(), "stargate-drain-irc-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = openStore(join(directory, "stargate.sqlite"));
  cleanup.push(() => store.close());

  const config = Schema.decodeUnknownSync(ircSchema)({
    id: "galactica-irc",
    server: { host: "127.0.0.1", port: fake.port, tls: false },
    account: "galactica",
    passwordEnv: "STARGATE_IRC_GALACTICA",
    channels: ["#galactica", ...blocked],
    access: {
      ...(!options.grants && { allowedAccounts: ["jack"] }),
      ...(!options.standard && { channelRequests: "nick-mention" }),
    },
    ...(options.grants && {
      fleetPolicy: {
        permissionSource: "subspace",
        role: "captain",
        assignedCheckout: "/workspace",
        capabilities: ["read_code"],
      },
    }),
    backend: {
      type: "opencode",
      url: "http://localhost:4096",
      directory: "/workspace",
      sessionID: "ses_captain",
    },
  });

  const ship = await IrcShip.create(config, store, pino({ level: "silent" }), {
    env: { STARGATE_IRC_GALACTICA: "captain-pass" },
    timing: { reconnectMinMs: 20, intervalMs: 5, burst: 50 },
    readyMs: 2000,
    ...(options.grants && { grants: options.grants }),
  });

  cleanup.push(() => ship.close());
  const [captain] = ship.registrations;

  if (!captain) {
    throw new Error("missing captain");
  }

  const job = (
    name: string,
    channel = "#galactica",
    reply?: string,
    user = "jack",
  ) => {
    const eventId = `${channel}:${name}`;

    store.enqueue({
      botKey: captain.key,
      eventId,
      conversation: `${channel}:root`,
      channel,
      thread: "root",
      user,
      text: `galactica: ${name}`,
    });

    const id = store.queuedJob(captain.key, eventId)?.id;

    if (id === undefined) {
      throw new Error("missing job");
    }

    if (reply) {
      store.running(id);
      store.respond(id, [reply]);
    }
  };

  const prompts: string[] = [];

  const backend: AgentBackend = {
    sessionID: "ses_captain",
    async createSession() {
      return "ses_captain";
    },
    async prompt(_session, text) {
      prompts.push(text);

      return "earlier reply";
    },
    async close() {},
  };

  const control: DrainControl | undefined = hold && {
    held: () => hold.value,
    tick() {},
    attach() {},
  };

  const controller = new AbortController();

  const start = () => {
    const worker = new Gateway(
      captain.settings,
      captain.identity,
      store,
      backend,
      captain.delivery,
      captain.log,
      undefined,
      undefined,
      captain.transport,
      undefined,
      undefined,
      undefined,
      control,
    ).work(controller.signal);

    cleanup.push(async () => {
      controller.abort();
      await worker;
    });
  };

  const status = (name: string, channel = "#galactica") =>
    store.jobByEvent(captain.key, `${channel}:${name}`)?.status;

  const posted = (text: string) =>
    fake
      .received("galactica")
      .filter((line) => line.includes("PRIVMSG") && line.includes(text)).length;

  const joined = () => captain.client.inChannel("#galactica");

  const attempts = (name: string) =>
    store.jobByEvent(captain.key, `#galactica:${name}`)?.attempts;

  return {
    fake,
    inviteOnly,
    ship,
    job,
    start,
    status,
    posted,
    prompts,
    joined,
    attempts,
  };
}

test(
  "held drain, IRC not yet joined: the saved reply goes out after the join; the held request after the drain",
  async () => {
    const hold = { value: true };
    const w = await world(hold);
    w.job("earlier");
    w.job("saved", "#galactica", "the saved reply");
    w.start();
    await delay(500);
    expect(w.status("saved")).toBe("responding");
    w.ship.start(() => true);
    await until(() => w.status("saved") === "done", 10_000, "delivered");
    expect(w.posted("the saved reply")).toBe(1);
    expect(w.prompts).toEqual([]);
    hold.value = false;
    await until(() => w.prompts.length === 1, 10_000, "held request answered");
  },
  timeout,
);

test(
  "the drain ends while IRC is still away: the normal path takes over in order",
  async () => {
    const hold = { value: true };
    const w = await world(hold);
    w.job("earlier");
    w.job("saved", "#galactica", "the saved reply");
    w.start();
    await delay(500);
    expect(w.status("saved")).toBe("responding");
    hold.value = false;
    await until(() => w.status("saved") !== "responding", 10_000, "settled");
    // As on main: the held request is refused first, then the reply fails.
    expect(w.status("earlier")).toBe("failed");
    expect(w.status("saved")).toBe("failed");
    expect(w.prompts).toEqual([]);
    expect(w.posted("the saved reply")).toBe(0);
  },
  timeout,
);

test(
  "held drain: a reachable channel still delivers, even behind an unreachable one",
  async () => {
    const hold = { value: true };
    const w = await world(hold);

    // More unreachable replies than the poll's limit, all older, one per channel.
    for (const channel of blocked) {
      w.job("blocked", channel, "the blocked reply");
    }

    w.job("earlier");
    w.job("saved", "#galactica", "the saved reply");
    w.ship.start(() => true);
    await until(w.joined, 5000, "joined");
    w.start();
    await until(() => w.status("saved") === "done", 10_000, "delivered");
    expect(w.posted("the saved reply")).toBe(1);
    expect(w.status("blocked", "#blocked6")).toBe("responding");
    expect(w.posted("the blocked reply")).toBe(0);
    expect(w.prompts).toEqual([]);
  },
  timeout,
);

test(
  "without a drain nothing changes: a reply polled while IRC is away fails as before",
  async () => {
    const w = await world();
    w.job("saved", "#galactica", "the saved reply");
    w.start();
    await until(() => w.status("saved") === "failed", 10_000, "failed");
    expect(w.posted("the saved reply")).toBe(0);
  },
  timeout,
);

test(
  "standard mode, held drain, IRC down: the reply uses no delivery attempts and goes out after the join",
  async () => {
    const hold = { value: true };
    const w = await world(hold, { standard: true });
    w.job("earlier");
    w.job("saved", "#galactica", "the saved reply");
    w.start();
    // Longer than the delivery's wait for a connection (readyMs).
    await delay(3000);
    expect(w.status("saved")).toBe("responding");
    expect(w.attempts("saved")).toBe(0);
    w.ship.start(() => true);
    await until(() => w.status("saved") === "done", 10_000, "delivered");
    expect(w.posted("the saved reply")).toBe(1);
    expect(w.prompts).toEqual([]);
  },
  timeout,
);

test(
  "held drain: the client leaves the channel during the grant refresh; the reply goes out once after the rejoin",
  async () => {
    const hold = { value: true };
    const roster = { humanAccounts: ["jack"], agentAccounts: ["other"] };
    let gate: Promise<void> | undefined;
    let open = () => {};
    let refreshing = false;

    const w = await world(hold, {
      grants: async () => {
        if (gate) {
          refreshing = true;
          await gate;
        }

        return roster;
      },
    });

    w.ship.start(() => true);
    await until(w.joined, 5000, "joined");
    gate = new Promise((resolve) => {
      open = resolve;
    });
    w.job("earlier");
    w.job("saved", "#galactica", "the saved reply");
    w.start();
    await until(() => refreshing, 5000, "refreshing");
    // The channel closes and the client drops before the refresh returns.
    w.inviteOnly.push("#galactica");
    w.fake.drop("galactica");
    await until(() => !w.joined(), 5000, "left");
    gate = undefined;
    open();
    await delay(800);
    expect(w.status("saved")).toBe("responding");
    expect(w.attempts("saved")).toBe(0);
    expect(w.posted("the saved reply")).toBe(0);
    w.inviteOnly.splice(w.inviteOnly.indexOf("#galactica"), 1);
    w.fake.drop("galactica");
    await until(() => w.status("saved") === "done", 10_000, "delivered");
    expect(w.posted("the saved reply")).toBe(1);
  },
  timeout,
);

test(
  "held drain: a denied sender on a reachable channel still fails at once",
  async () => {
    const hold = { value: true };
    const w = await world(hold);
    w.ship.start(() => true);
    await until(w.joined, 5000, "joined");
    w.job("earlier", "#galactica", undefined, "intruder");
    w.job("saved", "#galactica", "the saved reply", "intruder");
    w.start();
    await until(() => w.status("saved") === "failed", 2000, "failed");
    expect(w.posted("the saved reply")).toBe(0);
  },
  timeout,
);
