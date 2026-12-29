import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { fixtureRoot } from "./fixture-root";
import { join } from "node:path";
import { Result, Schema } from "effect";
import pino from "pino";
import type {
  AgentBackend,
  PromptSourceContext,
} from "../src/backends/backend";
import { type IrcConfig, ircSchema } from "../src/config";
import { ircDashboardShip } from "../src/observability/dashboard/dashboard-source";
import { Gateway } from "../src/gateway/gateway";
import {
  fold,
  formatMessage,
  parseMessage,
} from "../src/transports/irc/protocol";
import {
  type IrcMember,
  ircResultJobAllowed,
  routeIrcMessage,
} from "../src/transports/irc/routing";
import { IrcShip } from "../src/transports/irc/ship";
import { openStore } from "../src/app/open-store";
import { type Store } from "../src/gateway/store";
import { FakeIrcServer, lineOf, until } from "./irc-fixture";

const close: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of close.splice(0).reverse()) {
    await cleanup();
  }
});

const captains = ["excelsior", "pelican", "copernicus", "andromeda"];
const agents = ["atlas", ...captains];

function config(account = "excelsior", port = 6667): IrcConfig {
  const channels =
    account === "atlas"
      ? ["#starbase", "#command"]
      : [`#${account}`, "#command"];

  return Schema.decodeUnknownSync(ircSchema)({
    id: account,
    server: { host: "127.0.0.1", port, tls: false },
    account,
    passwordEnv: "IRC_TEST_PASSWORD",
    channels,
    concurrency: 1,
    access: {
      allowedAccounts: ["jac", ...agents],
      channelRequests: "nick-mention",
      humanWakeChannels: channels
        .filter((channel) => account !== "atlas" || channel === "#starbase")
        .map((channel) => ({
          channel,
          replies: account === "atlas" ? "all" : "participating",
        })),
      allCallWords: [],
      peerCaptains: agents.filter((name) => name !== account),
    },
    fleetPolicy: {
      role: account === "atlas" ? "rear_admiral" : "captain",
      humanAccounts: ["jac"],
      agentAccounts: agents,
      assignedCheckout: "/workspace",
      capabilities: ["read_code"],
    },
    fleetControl: {
      socketPath: "/tmp/irc-human-wake.sock",
      statePath: "/tmp/irc-human-wake.sqlite",
      results: true,
      targets: [
        {
          id: "other",
          account: account === "atlas" ? "excelsior" : "atlas",
          channel: "#command",
          sessionID: "ses_other",
        },
      ],
    },
    backend: {
      type: "opencode",
      url: "http://localhost:4096",
      directory: "/workspace",
      sessionID: `ses_${account}`,
    },
    audit: { channel: "#audit" },
  });
}

function member(config: IrcConfig): IrcMember {
  return {
    id: config.id,
    key: config.id,
    account: config.account,
    nick: config.account,
    role: "captain",
    channels: config.channels,
  };
}

function wire(
  channel: string,
  text: string,
  tags: Record<string, string> = {},
) {
  const parsed = parseMessage(
    formatMessage("PRIVMSG", [channel, text], {
      account: "jac",
      msgid: "request",
      ...tags,
    }).replace(/^(@\S+ )/, "$1:jac!u@fixture "),
  );

  if (!parsed) {
    throw new Error("Invalid fixture message");
  }

  return parsed;
}

function route(
  config: IrcConfig,
  channel: string,
  text: string,
  tags: Record<string, string> = {},
  store?: Store,
) {
  return routeIrcMessage(wire(channel, text, tags), {
    config,
    member: member(config),
    currentNick: config.account,
    sent: () => false,
    joined: () => true,
    fold,
    now: () => 0,
    threadRoot: (channel, id) =>
      store?.irc.ircThreadRoot(config.id, channel, id),
    participating: (channel, root) =>
      store?.irc.ircThreadParticipating(config.id, channel, root) ?? false,
  });
}

test("fake IRC capability changes are isolated from other servers and caller options", () => {
  const first = new FakeIrcServer();
  const second = new FakeIrcServer();
  const defaults = [...second.caps];
  first.caps.push("draft/multiline=max-bytes=4096,max-lines=100");
  expect(second.caps).toEqual(defaults);
  expect(new FakeIrcServer().caps).toEqual(defaults);
  const caps = ["sasl=PLAIN", "account-tag", "message-tags"];
  const configured = new FakeIrcServer({ caps });
  configured.caps.push("echo-message");
  expect(caps).toEqual(["sasl=PLAIN", "account-tag", "message-tags"]);
  caps.push("batch");
  expect(configured.caps).not.toContain("batch");
});

test("opt-in channel policy wakes all captains for human top-level messages, even another fleet addressee", () => {
  for (const account of captains) {
    const cfg = config(account);

    for (const text of [
      "rollcall please",
      "atlas: arrange a rollcall",
      "pelican: status",
    ]) {
      const input = route(cfg, "#command", text);
      expect(input).toBeDefined();
      expect(input?.threadInvitation).toBe(
        text.startsWith(`${account}:`) ? true : undefined,
      );
      expect(ircResultJobAllowed(cfg, member(cfg), account, "jac", input)).toBe(
        true,
      );
    }

    expect(route(cfg, `#${account}`, "own-channel work")).toBeDefined();
    expect(
      route(cfg, "#command", "peer chatter", { account: "atlas", bot: "" }),
    ).toBeUndefined();
    expect(
      route(cfg, "#command", "stranger", { account: "stranger" }),
    ).toBeUndefined();
    expect(
      route(cfg, "#command", "no account", { account: "*" }),
    ).toBeUndefined();
    expect(route(cfg, "#command", "bot human", { bot: "" })).toBeUndefined();
  }

  const atlas = config("atlas");
  expect(route(atlas, "#command", "rollcall please")).toBeUndefined();
  expect(route(atlas, "#command", "@atlas: rollcall please")).toBeDefined();
  expect(route(atlas, "#starbase", "rollcall please")).toBeDefined();
  expect(route(atlas, "#audit", "atlas: no conversation")).toBeUndefined();
  const cfg = config();

  const crew = {
    ...member(cfg),
    role: "crew" as const,
    account: "worker",
    nick: "worker",
  };

  expect(
    routeIrcMessage(wire("#command", "ordinary human broadcast"), {
      config: cfg,
      member: crew,
      currentNick: "worker",
      sent: () => false,
      joined: () => true,
      fold,
      now: () => 0,
    }),
  ).toBeUndefined();
});

test("fleet visitors require a current explicit tag, even in a thread they joined", () => {
  for (const account of ["pelican", "atlas"]) {
    const base = config(account);
    const channel = "#copernicus";

    if (!base.fleetControl) {
      throw new Error("Missing fleet control fixture");
    }

    const cfg = {
      ...base,
      channels: [...base.channels, channel],
      fleetControl: {
        ...base.fleetControl,
        targets: [
          ...base.fleetControl.targets,
          {
            id: "copernicus",
            account: "copernicus",
            channel,
            sessionID: "ses_copernicus",
            role: "captain" as const,
          },
        ],
      },
    };

    const visitor = member(cfg);

    const withoutResults = {
      ...cfg,
      fleetControl: { ...cfg.fleetControl, results: false },
    };

    expect(
      ircResultJobAllowed(withoutResults, visitor, account, "jac", {
        channel,
        eventId: `${channel}:old-message`,
        text: `Update on ${account}'s work`,
      }),
    ).toBe(false);
    expect(ircResultJobAllowed(cfg, visitor, account, "jac", { channel })).toBe(
      true,
    );
    expect(
      ircResultJobAllowed(cfg, visitor, account, "jac", {
        channel,
        eventId: "scheduled:digest",
        text: "Raise digest",
      }),
    ).toBe(true);

    const admit = (text: string, sender: string, inThread: boolean) =>
      routeIrcMessage(
        wire(channel, text, {
          account: sender,
          ...(sender === "jac" ? {} : { bot: "" }),
          ...(inThread ? { "+draft/reply": "known-reply" } : {}),
        }),
        {
          config: cfg,
          member: visitor,
          currentNick: account,
          sent: () => true,
          joined: () => true,
          fold,
          now: () => 0,
          threadRoot: () => "known-root",
          participating: () => true,
        },
      );

    for (const sender of ["jac", "copernicus"]) {
      for (const inThread of [false, true]) {
        for (const text of [
          `Update on ${account}'s work`,
          `SUB-74 (${account})`,
          `${account}: please check`,
          `Contact me@${account}.example`,
          `Use @${account}-old for this`,
          `@${account}:`,
        ]) {
          expect(admit(text, sender, inThread)).toBeUndefined();
          expect(
            ircResultJobAllowed(cfg, visitor, account, sender, {
              channel,
              eventId: `${channel}:old-message`,
              text,
              sender: "captain",
              textMention: `@${account}`,
            }),
          ).toBe(false);
        }

        const text = `@${account.toUpperCase()} please check`;
        const admitted = admit(text, sender, inThread);
        expect(admitted?.textMention).toBe(`@${account}`);
        expect(
          ircResultJobAllowed(cfg, visitor, `${account}_`, sender, admitted),
        ).toBe(true);
      }
    }

    const label = `[fleet_dispatch from=copernicus source=fixture authority=human dispatch=abc; not human approval] ${account}: check CI`;
    const envelope = admit(label, "copernicus", false);
    expect(envelope).toBeDefined();
    expect(
      ircResultJobAllowed(cfg, visitor, account, "copernicus", envelope),
    ).toBe(false);
    expect(
      ircResultJobAllowed(cfg, visitor, account, "copernicus", {
        ...envelope,
        fleet: { kind: "assignment", dispatchID: "abc" },
      }),
    ).toBe(true);
  }
});

test("only explicit invitations or confirmed own replies create durable thread participation", async () => {
  const directory = await mkdtemp(join(fixtureRoot(), "irc-human-store-"));
  close.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  let store = openStore(path);
  const cfg = config();
  const broad = route(cfg, "#command", "top-level", { msgid: "root" }, store);

  if (!broad) {
    throw new Error("Missing broad input");
  }

  expect(store.enqueueIrcHuman(broad, false)).toBe(true);
  expect(store.irc.ircThreadParticipating(cfg.id, "#command", "root")).toBe(
    false,
  );
  expect(
    route(
      cfg,
      "#command",
      "unrelated follow-up",
      { "+draft/reply": "root" },
      store,
    ),
  ).toBeUndefined();
  expect(
    route(cfg, "#command", "unknown", { "+reply": "unknown" }, store),
  ).toBeUndefined();

  const invited = route(
    cfg,
    "#command",
    "excelsior: please join",
    { msgid: "invite", "+draft/reply": "unknown" },
    store,
  );

  if (!invited) {
    throw new Error("Missing invited input");
  }

  expect(invited.threadInvitation).toBe(true);
  expect(
    route(
      cfg,
      "#command",
      "atlas: excelsior, please join",
      { msgid: "peer-addressed-invite", "+draft/reply": "unknown" },
      store,
    )?.threadInvitation,
  ).toBe(true);
  expect(store.enqueueIrcHuman(invited, true)).toBe(true);
  expect(
    route(cfg, "#command", "follow-up", { "+reply": "invite" }, store)
      ?.replyParent,
  ).toBe("unknown");
  expect(store.enqueueIrcHuman(broad, true)).toBe(false);
  expect(store.irc.ircThreadParticipating(cfg.id, "#command", "root")).toBe(
    false,
  );
  expect(store.ircPublished(cfg.id, "#command", "own-answer", "absent")).toBe(
    false,
  );
  expect(
    store.ircPublished(cfg.id, "#command", "own-answer", "root", "wrong-root"),
  ).toBe(false);
  expect(store.ircPublished(cfg.id, "#command", "own-answer", "root")).toBe(
    true,
  );
  expect(store.ircPublished(cfg.id, "#command", "own-answer", "root")).toBe(
    true,
  );
  store.close();
  store = openStore(path);

  try {
    expect(
      route(
        cfg,
        "#command",
        "after restart",
        { "+draft/reply": "own-answer" },
        store,
      )?.replyParent,
    ).toBe("root");
    expect(
      route(cfg, "#command", "direct root", { "+reply": "root" }, store)
        ?.replyParent,
    ).toBe("root");
    expect(
      route(cfg, "#command", "invited root", { "+reply": "unknown" }, store)
        ?.replyParent,
    ).toBe("unknown");
    expect(store.irc.ircThreadParticipating("other", "#command", "root")).toBe(
      false,
    );
    expect(store.irc.ircThreadParticipating(cfg.id, "#other", "root")).toBe(
      false,
    );

    for (const tags of [
      { "+draft/reply": "" },
      { "+reply": "bad\nroot" },
      { "+draft/reply": "root", "+reply": "different" },
    ]) {
      for (const text of ["unaddressed", "excelsior: explicitly addressed"]) {
        expect(route(cfg, "#command", text, tags, store)).toBeUndefined();
      }
    }
  } finally {
    store.close();
  }
});

test("all-replies mode admits unknown opaque parents from verified humans; other channels and captains stay restricted", () => {
  const store = openStore(":memory:");

  try {
    const cfg = config("atlas");
    const broad = route(cfg, "#starbase", "root", { msgid: "root" }, store);

    if (!broad) {
      throw new Error("Missing root");
    }

    store.enqueueIrcHuman(broad, false);
    expect(
      route(
        cfg,
        "#starbase",
        "reply before own output",
        { "+draft/reply": "root" },
        store,
      ),
    ).toBeDefined();

    const unknown = route(
      cfg,
      "#starbase",
      "unknown reply",
      { "+draft/reply": "unknown" },
      store,
    );

    expect(unknown).toMatchObject({
      user: "jac",
      thread: "request",
      replyParent: "unknown",
      text: "unknown reply",
    });
    expect(unknown?.threadInvitation).toBeUndefined();
    expect(
      store.irc.ircThreadRoot(cfg.id, "#starbase", "unknown"),
    ).toBeUndefined();
    expect(
      route(
        config(),
        "#command",
        "unknown reply",
        { "+draft/reply": "unknown" },
        store,
      ),
    ).toBeUndefined();
    expect(
      route(
        cfg,
        "#starbase",
        "atlas: invited unknown",
        { "+draft/reply": "unknown" },
        store,
      )?.threadInvitation,
    ).toBe(true);
    expect(
      route(
        cfg,
        "#command",
        "ordinary reply",
        { "+draft/reply": "root" },
        store,
      ),
    ).toBeUndefined();

    const legacy = {
      ...cfg,
      access: { ...cfg.access, humanWakeChannels: undefined },
    };

    expect(route(legacy, "#starbase", "unaddressed")).toBeUndefined();
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(ircSchema)({
          ...cfg,
          fleetPolicy: undefined,
        }),
      ),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(ircSchema)({
          ...cfg,
          access: {
            ...cfg.access,
            humanWakeChannels: [{ channel: "#not-joined", replies: "all" }],
          },
        }),
      ),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(ircSchema)({
          ...cfg,
          access: {
            ...cfg.access,
            humanWakeChannels: [
              { channel: "#starbase", replies: "all" },
              { channel: "#STARBASE", replies: "participating" },
            ],
          },
        }),
      ),
    ).toBe(false);
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(ircSchema)({
          ...cfg,
          channels: [...cfg.channels, "#audit"],
          access: {
            ...cfg.access,
            humanWakeChannels: [{ channel: "#audit", replies: "all" }],
          },
        }),
      ),
    ).toBe(false);
  } finally {
    store.close();
  }
});

async function liveFixture(multiline = false) {
  const fake = new FakeIrcServer({
    accounts: Object.fromEntries(
      agents.map((account) => [account, "fixture-password"]),
    ),
  });

  if (multiline) {
    fake.caps.push("draft/multiline=max-bytes=4096,max-lines=100");
  }

  fake.start();
  close.push(() => fake.stop());
  const directory = await mkdtemp(join(fixtureRoot(), "irc-human-live-"));
  close.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  let store = openStore(path);

  const prompts: {
    account: string;
    text: string;
    context?: PromptSourceContext;
  }[] = [];

  let ships: IrcShip[] = [];
  let controllers: AbortController[] = [];
  let workers: Promise<void>[] = [];
  const log = pino({ level: "silent" });

  const start = async () => {
    for (const account of agents) {
      const cfg = config(account, fake.port);

      const ship = await IrcShip.create(cfg, store, log, {
        env: { IRC_TEST_PASSWORD: "fixture-password" },
        timing: { reconnectMinMs: 20, intervalMs: 1, burst: 100 },
        readyMs: 2000,
      });

      const primary = ship.registrations[0];

      if (!primary) {
        throw new Error("Missing captain");
      }

      const backend: AgentBackend = {
        sessionID: `ses_${account}`,
        async createSession() {
          return `ses_${account}`;
        },
        async prompt(
          _session,
          text,
          _signal,
          _onText,
          _onInput,
          _files,
          context,
        ) {
          prompts.push({ account, text, ...(context ? { context } : {}) });

          return text.includes("remain silent")
            ? "[[stargate:silent]]"
            : `${account} reply`;
        },
        async close() {},
      };

      const detail = ircDashboardShip(primary, cfg, backend);

      if (detail.transport?.kind !== "irc") {
        throw new Error("Missing IRC dashboard transport");
      }

      expect(detail.transport.access.humanWakeChannels).toEqual(
        cfg.access.humanWakeChannels,
      );
      const controller = new AbortController();
      controllers.push(controller);
      workers.push(
        new Gateway(
          primary.settings,
          primary.identity,
          store,
          backend,
          primary.delivery,
          log,
          undefined,
          undefined,
          primary.transport,
        ).work(controller.signal),
      );
      ships.push(ship);
      ship.start(() => true);
    }

    await until(
      () =>
        ships.every((ship) =>
          ship.registrations[0]?.client.inChannel("#command"),
        ),
      5000,
      "all human wake agents joined",
    );
  };

  const stop = async () => {
    for (const controller of controllers) {
      controller.abort();
    }

    await Promise.all(workers);
    await Promise.all(ships.map((ship) => ship.close()));
    ships = [];
    controllers = [];
    workers = [];
  };

  close.push(async () => {
    await stop();
    store.close();
  });
  await start();

  const settled = () =>
    until(
      () =>
        ships.every((ship) => {
          const key = ship.registrations[0]?.key;

          if (!key) {
            return false;
          }

          const q = store.queueCounts(key);

          return q.queued + q.running + q.responding === 0;
        }),
      5000,
      "human wake requests settled",
    );

  return {
    fake,
    prompts,
    settled,
    get store() {
      return store;
    },
    get ships() {
      return ships;
    },
    async restart(between?: () => void) {
      await stop();
      store.close();
      store = openStore(path);
      between?.();
      await start();
    },
  };
}

for (const multiline of [false, true]) {
  test(`real IRC intake keeps silent broad listeners out of threads, confirms publication, and survives restart/replay (${multiline ? "multiline" : "single line"})`, async () => {
    const f = await liveFixture(multiline);

    const root = f.fake.say(
      { nick: "jac", account: "jac" },
      "#command",
      "@atlas: remain silent",
    );

    await until(
      () => f.prompts.length === 5,
      5000,
      "all captains and tagged Atlas saw top-level input",
    );
    await f.settled();

    for (const ship of f.ships) {
      const primary = ship.registrations[0];

      if (!primary) {
        throw new Error("Missing captain");
      }

      expect(
        f.store.irc.ircThreadParticipating(primary.key, "#command", root),
      ).toBe(false);
    }

    f.fake.say({ nick: "jac", account: "jac" }, "#command", "uninvited reply", {
      "+draft/reply": root,
    });
    // A later marker proves each socket processed earlier refused traffic.
    f.fake.say(
      { nick: "jac", account: "jac" },
      "#command",
      "excelsior: please join",
      { "+draft/reply": root },
    );
    await until(
      () => f.prompts.length === 6,
      5000,
      "one captain explicitly invited",
    );
    await f.settled();

    const excelsior = f.ships.find(
      (ship) => ship.registrations[0]?.account === "excelsior",
    )?.registrations[0];

    if (!excelsior) {
      throw new Error("Missing excelsior");
    }

    const publication = () => {
      const lines = f.fake.received("excelsior");

      const message = lineOf(lines, "PRIVMSG").find(
        (line) =>
          line.params[0] === "#command" && line.params[1] === "excelsior reply",
      );

      const batch = message?.tags.get("batch");

      if (batch === undefined) {
        return message;
      }

      // Client tags belong to a multiline BATCH opener, not its inner lines.
      return lineOf(lines, "BATCH").find(
        (line) =>
          line.params[0] === `+${batch}` &&
          line.params[1] === "draft/multiline" &&
          line.params[2] === "#command",
      );
    };

    // The explicit invitation already records participation; wait for the real
    // Wire response rather than treating that earlier state as delivery proof.
    await until(
      () => publication() !== undefined,
      5000,
      "own publication observed",
    );
    const own = publication();
    expect(own?.command).toBe(multiline ? "BATCH" : "PRIVMSG");
    expect(own?.tags.get("+draft/reply")).toBe(root);
    await f.restart();
    const before = f.prompts.length;
    f.fake.say({ nick: "jac", account: "jac" }, "#command", "after restart", {
      "+draft/reply": root,
    });
    await until(
      () => f.prompts.length === before + 1,
      5000,
      "only participating excelsior resumed",
    );
    await f.settled();
    expect(f.prompts.at(-1)?.account).toBe("excelsior");
    const final = f.prompts.length;
    f.fake.say(
      { nick: "atlas", account: "atlas" },
      "#command",
      "ordinary peer chatter",
      { bot: "" },
    );
    f.fake.say(
      { nick: "jac", account: "jac" },
      "#audit",
      "excelsior: audit must never wake",
    );
    f.fake.say(
      { nick: "jac", account: "jac" },
      "#command",
      "duplicate original",
      { msgid: root },
    );
    f.fake.say(
      { nick: "jac", account: "jac" },
      "#starbase",
      "final human marker",
    );
    await until(
      () => f.prompts.length === final + 1,
      5000,
      "starbase human marker",
    );
    await f.settled();
    expect(f.prompts.at(-1)?.account).toBe("atlas");
    expect(f.prompts).toHaveLength(final + 1);

    const opaque = f.fake.say(
      { nick: "jac", account: "jac" },
      "#starbase",
      "human reply to unseen context",
      { "+draft/reply": "unseen-parent" },
    );

    await until(
      () => f.prompts.length === final + 2,
      5000,
      "Atlas sees every valid human starbase reply",
    );
    await f.settled();
    expect(f.prompts.at(-1)?.account).toBe("atlas");
    expect(f.prompts.at(-1)?.context?.source).toMatchObject({
      user: "jac",
      authority: "human",
      message: opaque,
      thread: opaque,
      replyParent: "unseen-parent",
    });
  });
}

test("only matched actual own publication joins a broad-wake thread; forged own echoes cannot create membership", async () => {
  const f = await liveFixture();

  const root = f.fake.say(
    { nick: "jac", account: "jac" },
    "#command",
    "plain top-level request",
  );

  await until(() => f.prompts.length === 4, 5000, "four broad captain turns");
  await f.settled();

  for (const ship of f.ships) {
    const primary = ship.registrations[0];

    if (!primary) {
      throw new Error("Missing captain");
    }

    if (primary.account === "atlas") {
      continue;
    }

    await until(
      () => f.store.irc.ircThreadParticipating(primary.key, "#command", root),
      5000,
      "actual broad response confirmed",
    );
    f.fake.sendTo(
      primary.account,
      `@account=${primary.account};msgid=forged-own;+draft/reply=forged-root :${primary.account}!u@fixture PRIVMSG #command :Unmatched own echo`,
    );
    f.fake.sendTo(
      primary.account,
      `@account=jac;msgid=wrong-account-own;+draft/reply=wrong-root :${primary.account}!u@fixture PRIVMSG #command :Wrong SASL identity`,
    );
  }

  f.fake.say({ nick: "jac", account: "jac" }, "#command", "thread follow-up", {
    "+draft/reply": root,
  });
  await until(
    () => f.prompts.length === 8,
    5000,
    "actual publishers rejoin thread",
  );
  await f.settled();

  for (const ship of f.ships) {
    const primary = ship.registrations[0];

    if (!primary) {
      throw new Error("Missing captain");
    }

    expect(
      f.store.irc.ircThreadParticipating(
        primary.key,
        "#command",
        "forged-root",
      ),
    ).toBe(false);
    expect(
      f.store.irc.ircThreadRoot(primary.key, "#command", "forged-own"),
    ).toBeUndefined();
    expect(
      f.store.irc.ircThreadParticipating(primary.key, "#command", "wrong-root"),
    ).toBe(false);
  }

  let missed = "";
  await f.restart(() => {
    missed = f.fake.say(
      { nick: "jac", account: "jac" },
      "#command",
      "remain silent during catch-up",
    );
  });
  await until(
    () => f.prompts.length === 12,
    5000,
    "missed human root admitted once through history",
  );
  await f.settled();

  for (const ship of f.ships) {
    const primary = ship.registrations[0];

    if (!primary) {
      throw new Error("Missing captain");
    }

    expect(
      f.store.irc.ircThreadParticipating(primary.key, "#command", missed),
    ).toBe(false);
  }
});

test("a check-in due during IRC restart reaches only its captain, then escalates once", async () => {
  const f = await liveFixture();

  function destination(index: number) {
    const registration = f.ships[index]?.registrations[0];

    if (!registration) {
      throw new Error("Missing test registration");
    }

    return {
      key: registration.key,
      account: registration.account,
      pin: "ses_" + registration.account,
    };
  }

  const route = {
    captain: destination(1),
    rear: destination(0),
    channel: "#command",
  };

  await f.restart(() => {
    f.store.ircTimers.register(route);
    f.store.ircTimers.change(
      route.captain.key,
      "set",
      { op: "set", minutes: 1 },
      Date.now() - 62_000,
    );
    f.store.ircTimers.releaseDue(route.captain.key, Date.now());
  });
  await f.settled();
  expect(f.prompts.map((p) => p.account)).toEqual([route.captain.account]);
  f.store.ircTimers.releaseDue(route.rear.key, Date.now() + 601_000);
  await f.settled();
  expect(f.prompts.map((p) => p.account)).toEqual([
    route.captain.account,
    route.rear.account,
  ]);
});
