import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import pino from "pino";
import type { AgentBackend } from "../src/backends/backend";
import { OpenCodeBackend } from "../src/backends/opencode/opencode";
import { ircSchema } from "../src/config";
import { Gateway } from "../src/gateway/gateway";
import { IrcClient } from "../src/transports/irc/client";
import { type IrcMessage, parseMessage } from "../src/transports/irc/protocol";
import { IrcShip } from "../src/transports/irc/ship";
import { BackendFailure } from "../src/shared/request-failure";
import { openStore } from "../src/app/open-store";
import type { TurnProgress } from "../src/shared/turn-progress";
import { FakeIrcServer, lineOf, until } from "./irc-fixture";
import { fixtureRoot } from "./fixture-root";

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

async function setup(
  options: {
    caps?: string[];
    features?: Record<string, boolean>;
    role?: "captain" | "rear_admiral" | "crew";
    turnStatusMs?: number;
    turnTimeoutMs?: number;
    deferWorker?: boolean;
    reconnectMinMs?: number;
  } = {},
) {
  const fake = new FakeIrcServer({
    accounts: { galactica: "captain-pass", observer: "observer-pass" },
    botAccounts: ["galactica"],
    ...(options.caps ? { caps: options.caps } : {}),
  }).start();

  cleanup.push(() => fake.stop());
  const directory = await mkdtemp(join(fixtureRoot(), "stargate-irc-typing-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "stargate.sqlite");
  const store = openStore(path);
  cleanup.push(() => store.close());

  const config = Schema.decodeUnknownSync(ircSchema)({
    id: "galactica-irc",
    server: { host: "127.0.0.1", port: fake.port, tls: false },
    account: "galactica",
    passwordEnv: "STARGATE_IRC_GALACTICA",
    channels: ["#galactica"],
    ...(options.features ? { features: options.features } : {}),
    ...(options.turnTimeoutMs === undefined
      ? {}
      : { turnTimeoutMs: options.turnTimeoutMs }),
    ...(options.role
      ? {
          access: { allowedAccounts: ["jack", "visitor"] },
          fleetPolicy: {
            role: options.role,
            humanAccounts: ["jack"],
            agentAccounts: ["visitor"],
            assignedCheckout: "/workspace",
            capabilities: ["read_code"],
          },
        }
      : {}),
    backend: {
      type: "opencode",
      url: "http://localhost:4096",
      directory: "/workspace",
      sessionID: "ses_captain",
    },
  });

  const ship = await IrcShip.create(config, store, pino({ level: "silent" }), {
    env: { STARGATE_IRC_GALACTICA: "captain-pass" },
    timing: {
      reconnectMinMs: options.reconnectMinMs ?? 20,
      intervalMs: 5,
      burst: 50,
      typingMs: 100,
      confirmMs: 250,
      ...(options.turnStatusMs ? { turnStatusMs: options.turnStatusMs } : {}),
    },
    readyMs: 2000,
  });

  let release = Promise.withResolvers<void>();
  let report: ((progress: TurnProgress) => void) | undefined;
  let prompts = 0;

  const backend: AgentBackend = {
    sessionID: "ses_captain",
    async createSession() {
      return "ses_captain";
    },
    async prompt(
      _session,
      _text,
      _signal,
      _onText,
      _onInput,
      _files,
      _context,
      onProgress,
    ) {
      prompts++;
      report = onProgress;
      await release.promise;
      release = Promise.withResolvers<void>();

      return "Done.";
    },
    async close() {},
  };

  const [captain] = ship.registrations;

  if (!captain) {
    throw new Error("missing captain");
  }

  const controller = new AbortController();

  const gatewayFor = (state: typeof store) =>
    new Gateway(
      captain.settings,
      captain.identity,
      state,
      backend,
      captain.delivery,
      captain.log,
      undefined,
      undefined,
      captain.transport,
    );

  const gateway = gatewayFor(store);
  let worker: Promise<void> | undefined;

  const startWorker = () => {
    worker ??= gateway.work(controller.signal);
  };

  if (!options.deferWorker) {
    startWorker();
  }

  ship.start(() => true);
  cleanup.push(async () => {
    release.resolve();
    controller.abort();
    await worker;
    await ship.close();
  });
  await until(() => captain.client.inChannel("#galactica"), 5000, "joined");

  return {
    fake,
    store,
    captain,
    backend,
    gateway,
    reopen() {
      const state = openStore(path);
      cleanup.push(() => state.close());

      return { store: state, gateway: gatewayFor(state) };
    },
    startWorker,
    prompts: () => prompts,
    finish: () => release.resolve(),
    fail: (error: Error) => release.reject(error),
    progress: (progress: TurnProgress) => report?.(progress),
  };
}

// Exercise the real OpenCode readers with a temporary gap between the prompt
// Result and the history projection. A native UI turn follows the answer.
async function replyFixture(
  visibleAfter: number,
  answer = "Tank full.",
  mode?: "quiet" | "untagged" | "restart",
) {
  const f = await setup({
    role: "captain",
    deferWorker: true,
    features: {
      fleetTyping: false,
      reactions: false,
      turnStatus: mode !== "quiet",
    },
    ...(mode === "untagged" && {
      caps: ["sasl=PLAIN", "account-tag", "labeled-response", "echo-message"],
    }),
  });

  const config = f.captain.settings.backend;

  if (config.type !== "opencode") {
    throw new Error("Missing OpenCode fixture");
  }

  let input = "";
  let next = "";
  let hideNext = false;
  let prompts = 0;
  let reads = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);

      if (url.pathname.endsWith("/prompt")) {
        prompts++;

        return Response.json({ data: { id: next || input } });
      }

      if (url.pathname.endsWith("/wait")) {
        return new Response(null, { status: 204 });
      }

      if (!url.pathname.endsWith("/message")) {
        return Response.json({
          data: { id: "ses_captain", time: { busy: 1, idle: 20 } },
        });
      }

      const limit = Number(url.searchParams.get("limit"));

      if (input && limit === 20) {
        reads++;
      }

      const history = [
        { id: "before", type: "user", text: "Earlier", time: { created: 1 } },
      ];

      const assistant = (id: string, created: number, text: string) => ({
        id,
        type: "assistant",
        time: { created, completed: created + 1 },
        content: [
          { type: "reasoning", text: "Internal" },
          { type: "text", text },
        ],
      });

      const data = input
        ? [
            ...(next
              ? [
                  ...(hideNext ? [] : [assistant("second", 11, "Pump ready.")]),
                  {
                    id: next,
                    type: "user",
                    text: "Pump",
                    time: { created: 9 },
                  },
                ]
              : []),
            assistant("other", 7, "Private answer"),
            { id: "ui", type: "user", text: "Other", time: { created: 6 } },
            ...(limit === 100 || reads > visibleAfter
              ? [assistant("answer", 4, answer)]
              : []),
            { id: input, type: "user", text: "Fuel", time: { created: 2 } },
            ...history,
          ]
        : history;

      return Response.json({ data: data.slice(0, limit), cursor: {} });
    },
  });

  cleanup.push(() => server.stop(true));
  const native = new OpenCodeBackend({ ...config, url: server.url.href });
  cleanup.push(() => native.close());
  f.backend.transcript = native.transcript.bind(native);
  f.backend.prompt = (session, text, signal, _sink, admit) =>
    native.prompt(session, text, signal, undefined, (id) => {
      if (input) {
        next = id;
      } else {
        input = id;
      }

      admit?.(id);
    });

  const ask = async (item: string) => {
    const request = f.fake.say(
      { nick: "jack", account: "jack" },
      "#galactica",
      `@galactica check the ${item}`,
    );

    const job = () =>
      f.store.jobByEvent(f.captain.key, `#galactica:${request}`);

    await until(() => job()?.status === "queued", 3000, "queued request");
    const current = job();

    if (!current) {
      throw new Error("Missing request");
    }

    if (mode === "restart") {
      // Simulate exit after storing the outcome and before confirming delivery.
      f.store.finish = () => false;
    }

    await f.gateway.process(current, new AbortController().signal);

    return { request, job };
  };

  return {
    ...f,
    ...(await ask("tank")),
    ask,
    calls: () => prompts,
    cursor: () => f.store.captainCursor(f.captain.key, "ses_captain").cursor,
    messages: () => lineOf(f.fake.received("galactica"), "PRIVMSG"),
    release: (onlyFirst = false) => {
      visibleAfter = 0;
      hideNext = onlyFirst;
    },
  };
}

test("IRC reconciles a later native turn without losing the original answer", async () => {
  const f = await replyFixture(1);
  expect(f.messages().map((line) => line.params[1])).toEqual(["Tank full."]);
  expect(f.messages()[0]?.tags.get("+draft/reply")).toBe(f.request);
  expect(f.cursor()).toBe("other");
  await f.gateway.catchUp(new AbortController().signal);
  expect(f.messages()).toHaveLength(1);
  expect(f.calls()).toBe(1);
});

test("IRC preserves the cursor while an owned answer is missing", async () => {
  const f = await replyFixture(Infinity);
  expect(f.job()?.failure).toBe("history");
  expect(f.store.requestProgress(f.captain.key)[0]?.stage).toBe("delayed");
  expect(f.cursor()).toBe("before");
  await f.gateway.catchUp(new AbortController().signal);
  expect(f.cursor()).toBe("before");
  expect(f.messages()).toEqual([]);

  const notices = () =>
    progressNotices(f.fake).filter(
      (line) => line.tags.get("+draft/reply") === f.request,
    );

  await until(() => notices().length > 0, 2000, "delayed notice");
  expect(notices().at(-1)?.tags.get("+stargate/progress")).toBe("reply");
  expect(notices().at(-1)?.tags.get("+stargate/result")).toBe("delayed");
  expect(
    notices().map((line) => line.tags.get("+stargate/progress")),
  ).not.toContain("completed");
  f.release();
  f.gateway.settle();
  f.startWorker();
  await until(
    () => f.messages().some((line) => line.params[1] === "Tank full."),
    4000,
    "recovered answer",
  );
  await until(
    () => notices().at(-1)?.tags.get("+stargate/progress") === "completed",
    2000,
    "completion after recovery",
  );
  expect(f.messages().map((line) => line.params[1])).toEqual(["Tank full."]);
  expect(f.store.requestProgress(f.captain.key)[0]).toMatchObject({
    stage: "completed",
    failure: null,
  });
  expect(f.cursor()).toBe("other");
  expect(f.calls()).toBe(1);
});

test("IRC recovers two requests once each when a later answer arrives first", async () => {
  const f = await replyFixture(Infinity);
  const next = await f.ask("pump");
  expect(next.job()?.failure).toBe("history");
  expect(f.cursor()).toBe("before");
  expect(f.messages()).toEqual([]);
  expect(
    progressNotices(f.fake).map((line) => line.tags.get("+stargate/progress")),
  ).not.toContain("failed");
  f.release(true);
  f.gateway.settle();
  await f.gateway.catchUp(new AbortController().signal);
  expect(f.cursor()).toBe("before");
  f.release();
  f.gateway.settle();
  f.startWorker();

  const answers = () =>
    f.messages().map((line) => [line.tags.get("+draft/reply"), line.params[1]]);

  await until(() => answers().length >= 2, 4000, "both recovered answers");
  f.gateway.settle();
  await f.gateway.catchUp(new AbortController().signal);
  expect(answers()).toEqual([
    [f.request, "Tank full."],
    [next.request, "Pump ready."],
  ]);
  expect(f.cursor()).toBe("second");
  expect(f.calls()).toBe(2);
});

test("IRC settles a genuinely empty turn with a tagged notice only", async () => {
  const f = await replyFixture(0, "");
  expect(f.store.requestProgress(f.captain.key)[0]?.stage).toBe("no-output");

  const result = () =>
    progressNotices(f.fake).find(
      (line) => line.tags.get("+stargate/progress") === "completed",
    );

  await until(() => Boolean(result()), 2000, "terminal notice");
  expect(result()?.tags.get("+draft/reply")).toBe(f.request);
  expect(result()?.tags.get("+stargate/result")).toBe("no-output");
  expect(f.messages()).toEqual([]);
  expect(f.cursor()).toBe("other");
  expect(f.calls()).toBe(1);
});

test("IRC restores the empty outcome after reopening without another prompt", async () => {
  const f = await replyFixture(0, "", "restart");
  expect(f.job()?.status).toBe("responding");
  const restart = f.reopen();

  const job = restart.store.jobByEvent(
    f.captain.key,
    `#galactica:${f.request}`,
  );

  if (!job) {
    throw new Error("Missing stored response");
  }

  await restart.gateway.process(job, new AbortController().signal);
  await until(
    () =>
      progressNotices(f.fake).some(
        (line) => line.tags.get("+stargate/result") === "no-output",
      ),
    2000,
    "resumed empty completion",
  );
  expect(f.calls()).toBe(1);
  expect(f.messages()).toEqual([]);
});

for (const mode of ["quiet", "untagged"] as const) {
  for (const empty of [true, false]) {
    test(`IRC ${mode} sends no fallback for a ${empty ? "text-free" : "delayed"} turn`, async () => {
      const f = await replyFixture(
        empty ? 0 : Infinity,
        empty ? "" : "Tank full.",
        mode,
      );

      f.fake.sendTo("galactica", "PING :after-outcome");
      await until(
        () =>
          lineOf(f.fake.received("galactica"), "PONG").some((line) =>
            line.params.includes("after-outcome"),
          ),
        2000,
        "outcome flushed",
      );
      expect(f.messages()).toEqual([]);
      expect(lineOf(f.fake.received("galactica"), "NOTICE")).toEqual([]);
      expect(f.calls()).toBe(1);
    });
  }
}

const typing = (lines: readonly string[], target: string) =>
  lineOf(lines, "TAGMSG")
    .filter((m) => m.params[0] === target)
    .map((m) => m.tags.get("+typing"));

function progressNotices(fake: FakeIrcServer) {
  return lineOf(fake.received("galactica"), "NOTICE").filter((notice) =>
    notice.tags.has("+stargate/progress"),
  );
}

async function observe(fake: FakeIrcServer) {
  const received: IrcMessage[] = [];

  const observer = new IrcClient(
    {
      host: "127.0.0.1",
      port: fake.port,
      tls: false,
      account: "observer",
      nick: "observer",
      password: "observer-pass",
      channels: ["#galactica"],
      log: pino({ level: "silent" }),
    },
    { message: (message) => received.push(message) },
  );

  const controller = new AbortController();
  const running = observer.run(controller.signal);
  cleanup.push(async () => {
    controller.abort();
    await running;
  });
  await until(() => observer.inChannel("#galactica"), 5000, "observer joined");

  return received;
}

test("IRC fleet typing accompanies the thread notice and clears before the reply", async () => {
  const { fake, store, captain, finish } = await setup({
    role: "rear_admiral",
    features: { liveProgress: false },
  });

  fake.say({ nick: "jack", account: "jack" }, "#galactica", "@galactica check");
  const states = () => typing(fake.received("galactica"), "#galactica");
  await until(
    () =>
      states().includes("active") &&
      lineOf(fake.received("galactica"), "NOTICE").length === 1,
    3000,
    "typing and acknowledgement",
  );
  finish();
  await until(() => store.queueCounts(captain.key).done === 1, 3000, "reply");
  expect(states().at(-1)).toBe("done");
});

test("irc typing: active while a turn runs, refreshed, then done before the reply", async () => {
  const { fake, store, captain, finish } = await setup();
  fake.say({ nick: "jack", account: "jack" }, "#galactica", "galactica: think");
  await until(
    () => typing(fake.received("galactica"), "#galactica").length >= 3,
    3000,
    "refresh",
  );
  finish();
  await until(() => store.queueCounts(captain.key).done === 1, 5000, "done");

  const sent = fake
    .received("galactica")
    .map((line) => line.replace(/^@\S+ /, ""))
    .filter(
      (line) =>
        line.startsWith("TAGMSG #galactica") ||
        line.startsWith("PRIVMSG #galactica"),
    );

  const states = typing(fake.received("galactica"), "#galactica");
  expect(states.slice(0, -1).every((state) => state === "active")).toBe(true);
  expect(states.at(-1)).toBe("done");
  // Done is sent before the reply text.
  expect(sent.at(-1)).toBe("PRIVMSG #galactica Done.");
  expect(sent.at(-2)).toBe("TAGMSG #galactica");
});

test("irc typing: direct messages type to the requester's verified nick", async () => {
  const { fake, store, captain, finish } = await setup();
  fake.say({ nick: "jackie", account: "jack" }, "galactica", "think");
  await until(
    () => typing(fake.received("galactica"), "jackie").length >= 1,
    3000,
    "typing",
  );
  finish();
  await until(() => store.queueCounts(captain.key).done === 1, 5000, "done");
  expect(typing(fake.received("galactica"), "jackie").at(-1)).toBe("done");
});

test("irc typing: stops when the direct nick changes hands", async () => {
  const { fake, store, captain, finish } = await setup();
  fake.say({ nick: "jackie", account: "jack" }, "galactica", "think");
  await until(
    () => typing(fake.received("galactica"), "jackie").length >= 2,
    3000,
    "typing",
  );
  // Jackie quits; another account takes the nick.
  fake.sendTo("galactica", ":jackie!u@outside QUIT :bye");
  fake.sendTo("galactica", ":carol!u@h JOIN #galactica carol :Carol");
  fake.sendTo("galactica", ":carol!u@h NICK jackie");
  await until(
    () => captain.client.boundNick("carol") === "jackie",
    2000,
    "nick taken",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const before = typing(fake.received("galactica"), "jackie").length;
  await new Promise((resolve) => setTimeout(resolve, 500));
  finish();
  await until(() => store.queueCounts(captain.key).running === 0, 5000, "end");
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Neither active nor done follows the nick to carol.
  expect(typing(fake.received("galactica"), "jackie")).toHaveLength(before);
});

test("irc typing: off without message-tags or with features.typing false", async () => {
  for (const options of [
    {
      caps: [
        "sasl=PLAIN",
        "account-tag",
        "server-time",
        "batch",
        "labeled-response",
      ],
    },
    { features: { typing: false } },
  ]) {
    const { fake, store, captain, finish } = await setup(options);
    fake.say(
      { nick: "jack", account: "jack" },
      "#galactica",
      "galactica: think",
    );
    await until(
      () => store.queueCounts(captain.key).running === 1,
      3000,
      "running",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    finish();
    await until(() => store.queueCounts(captain.key).done === 1, 5000, "done");
    expect(lineOf(fake.received("galactica"), "TAGMSG")).toHaveLength(0);
  }
});

for (const role of ["captain", "rear_admiral"] as const) {
  test(`irc fleet ${role}: reports confirmed progress without repeating it`, async () => {
    const { fake, store, captain, finish, progress } = await setup({
      role,
      features: { liveProgress: false, fleetTyping: false },
      turnStatusMs: 30,
    });

    expect(captain.settings.turnTimeoutMs).toBe(3_600_000);
    fake.say(
      { nick: "jack", account: "jack" },
      "#galactica",
      "@galactica check",
    );
    const notices = () => lineOf(fake.received("galactica"), "NOTICE");
    await until(() => notices().length === 2, 3000, "request status");
    const [ack, unconfirmed] = notices();
    expect(ack?.params).toEqual(["#galactica", "Checking that now…"]);
    expect(unconfirmed?.params).toEqual([
      "#galactica",
      "Stargate has no confirmed backend activity for this request.",
    ]);
    progress({ stage: "reasoning", observedAt: Date.UTC(2026, 10, 20, 2, 23) });
    await until(() => notices().length === 3, 3000, "reasoning status");
    const latest = notices().at(-1);
    expect(latest?.params).toEqual([
      "#galactica",
      "OpenCode reported model reasoning. Observed at 02:23 UTC.",
    ]);
    expect(ack?.tags.get("+draft/reply")).toBeTruthy();
    expect(latest?.tags.get("+draft/reply")).toBe(
      ack?.tags.get("+draft/reply"),
    );
    expect(typing(fake.received("galactica"), "#galactica")).toEqual([]);
    await Bun.sleep(90);
    expect(notices()).toHaveLength(3);
    finish();
    await until(() => notices().length === 4, 3000, "terminal notice");
    expect(store.queueCounts(captain.key).done).toBe(1);
    expect(notices().at(-1)?.tags.get("+stargate/progress")).toBe("completed");
  });
}

test("irc fleet: a settled turn cancels its delayed progress notice", async () => {
  const { fake, store, captain, finish } = await setup({
    role: "captain",
    features: { liveProgress: false },
    turnStatusMs: 500,
  });

  fake.say({ nick: "jack", account: "jack" }, "#galactica", "@galactica check");
  const notices = () => lineOf(fake.received("galactica"), "NOTICE");
  await until(() => notices().length === 1, 3000, "ack");
  finish();
  await until(() => notices().length === 2, 3000, "terminal notice");
  expect(store.queueCounts(captain.key).done).toBe(1);
  await Bun.sleep(550);
  expect(notices().map((m) => m.tags.get("+stargate/progress"))).toEqual([
    "received",
    "completed",
  ]);
});

test("irc fleet: timeout reports the last confirmed stage", async () => {
  const { fake, store, captain, finish, progress } = await setup({
    role: "captain",
    features: { liveProgress: false },
    turnStatusMs: 2000,
    turnTimeoutMs: 1000,
  });

  fake.say({ nick: "jack", account: "jack" }, "#galactica", "@galactica check");
  await until(
    () => store.queueCounts(captain.key).running === 1,
    3000,
    "running",
  );
  progress({ stage: "queued", observedAt: Date.UTC(2026, 10, 20, 2, 20) });
  await Bun.sleep(1050);
  finish();
  await until(() => store.queueCounts(captain.key).done === 1, 3000, "done");
  const replies = lineOf(fake.received("galactica"), "PRIVMSG");
  expect(replies.map((line) => line.params[1]).join(" ")).toContain(
    "OpenCode queued the request. Delivery to the model is unconfirmed. Observed at 02:20 UTC.",
  );
  await until(() => progressNotices(fake).length === 2, 3000, "failed notice");
  expect(
    progressNotices(fake).map((m) => m.tags.get("+stargate/progress")),
  ).toEqual(["received", "failed"]);
});

test("irc fleet: a configuration with crew rank keeps its typing behaviour", async () => {
  const { fake, store, captain, finish } = await setup({ role: "crew" });
  fake.say({ nick: "jack", account: "jack" }, "#galactica", "@galactica check");
  await until(
    () => typing(fake.received("galactica"), "#galactica").includes("active"),
    3000,
    "original typing",
  );
  expect(lineOf(fake.received("galactica"), "NOTICE")).toEqual([]);
  finish();
  await until(() => store.queueCounts(captain.key).done === 1, 3000, "done");
});

test("live IRC status reads the request observation while its model turn is still open", async () => {
  const { fake, store, captain, progress, finish } = await setup({
    role: "captain",
    turnStatusMs: 40,
  });

  const user = { nick: "jack", account: "jack" };
  const root = fake.say(user, "#galactica", "@galactica check");
  await until(
    () => store.queueCounts(captain.key).running === 1,
    3000,
    "open request",
  );
  const update = { stage: "reasoning" as const, observedAt: Date.now() };
  await until(
    () => {
      progress(update);

      return store.requestProgress(captain.key).length === 1;
    },
    3000,
    "observation",
  );
  await until(
    () =>
      lineOf(fake.received("galactica"), "NOTICE").some((x) =>
        x.params[1]?.includes("reported model reasoning"),
      ),
    3000,
    "first confirmed notice",
  );
  const job = store.jobByEvent(captain.key, `#galactica:${root}`);

  if (!job) {
    throw new Error("Missing request");
  }

  expect(
    store.requestProgress(captain.key, job.id, update.observedAt + 60_001)[0],
  ).toMatchObject({ request: job.id, stale: true, disconnected: false });
  expect(store.requestProgress(captain.key, job.id + 1)).toEqual([]);
  expect(store.requestProgress("other", job.id)).toEqual([]);
  fake.say(
    { nick: "visitor", account: "visitor" },
    "#galactica",
    "galactica: status",
    { "+draft/reply": root },
  );
  fake.say(user, "#galactica", "galactica: status", { "+draft/reply": root });
  await until(
    () =>
      lineOf(fake.received("galactica"), "PRIVMSG").some((m) =>
        m.params[1]?.includes("reported model reasoning"),
      ),
    3000,
    "read-only status",
  );
  expect(store.queueCounts(captain.key).queued).toBe(0);
  expect(typing(fake.received("galactica"), "#galactica")).toContain("active");
  expect(
    lineOf(fake.received("galactica"), "NOTICE").some((m) =>
      m.params[1]?.includes("Checking that now"),
    ),
  ).toBe(false);
  finish();
  await until(() => store.queueCounts(captain.key).done === 1, 3000, "reply");
  expect(typing(fake.received("galactica"), "#galactica").at(-1)).toBe("done");
});

test("IRC progress relays authenticated notices for two requests in the same thread", async () => {
  const { fake, finish, progress, prompts } = await setup({
    role: "captain",
    features: { liveProgress: true, fleetTyping: false, reactions: false },
    turnStatusMs: 30,
  });

  const wire = await observe(fake);
  const user = { nick: "jack", account: "jack" };
  const root = fake.say(user, "#galactica", "Fuel report", { msgid: "root-1" });

  const ask = (id: string, question: string) =>
    fake.say(user, "#galactica", `@galactica ${question}`, {
      msgid: id,
      "+draft/reply": root,
    });

  const first = ask("req-1", "Check the main tank");

  const firstReceived = () =>
    progressNotices(fake).some(
      (m) =>
        m.tags.get("+draft/reply") === first &&
        m.tags.get("+stargate/progress") === "received",
    );

  await until(() => prompts() === 1 && firstReceived(), 3000, "first turn");
  const second = ask("req-2", "Check the spare tank");
  fake.say(user, "#galactica", "Ordinary notice.", {}, "NOTICE");
  const observedAt = Date.UTC(2026, 10, 20, 2, 23);
  progress({ stage: "reasoning", observedAt, disconnected: true });
  await until(
    () =>
      progressNotices(fake).some(
        (m) => m.tags.get("+stargate/progress") === "reasoning,disconnected",
      ),
    3000,
    "observed disconnection",
  );
  progress({ stage: "completed", observedAt });
  await Bun.sleep(90);
  expect(
    progressNotices(fake).some(
      (m) => m.tags.get("+stargate/progress") === "completed",
    ),
  ).toBe(false);
  finish();

  await until(
    () =>
      prompts() === 2 &&
      progressNotices(fake).some(
        (m) =>
          m.tags.get("+draft/reply") === second &&
          m.tags.get("+stargate/progress") === "received",
      ),
    3000,
    "second turn",
  );
  finish();
  await until(
    () =>
      wire.filter((m) => m.tags.get("+stargate/progress") === "completed")
        .length === 2,
    3000,
    "two terminal notices",
  );

  // Timestamps and server-generated output msgids vary with the loopback run.
  const describe = (message: IrcMessage) => [
    message.command,
    message.source,
    message.tags.get("account"),
    message.tags.has("bot"),
    message.tags.get("+draft/reply"),
    message.tags.get("+stargate/progress"),
    ...message.params,
  ];

  const fixture = await Bun.file(
    new URL("./fixtures/irc-progress.irc", import.meta.url),
  ).text();

  const expected = fixture
    .trim()
    .split("\n")
    .map((line) => {
      const message = parseMessage(line);

      if (!message) {
        throw new Error("Invalid IRC transcript line");
      }

      return describe(message);
    });

  expect(wire.map(describe)).toEqual(expected);
});

test("IRC progress waits for a lost reply receipt to be retried without rerunning the model", async () => {
  const { fake, finish, prompts, store, captain } = await setup({
    role: "captain",
    features: { liveProgress: false },
  });

  const user = { nick: "jack", account: "jack" };
  const request = fake.say(user, "#galactica", "@galactica check");
  await until(() => prompts() === 1, 3000, "active prompt");
  fake.holdMessageConfirmation.add("galactica #galactica");
  finish();
  await until(
    () =>
      store.jobByEvent(captain.key, `#galactica:${request}`)?.attempts === 1,
    3000,
    "unconfirmed reply",
  );
  expect(
    progressNotices(fake).map((m) => m.tags.get("+stargate/progress")),
  ).toEqual(["received"]);
  fake.drop("galactica");
  fake.holdMessageConfirmation.clear();
  await until(
    () =>
      progressNotices(fake).some(
        (m) => m.tags.get("+stargate/progress") === "completed",
      ),
    5000,
    "retried reply and terminal notice",
  );
  expect(prompts()).toBe(1);
  expect(progressNotices(fake).at(-1)?.tags.get("+draft/reply")).toBe(request);
});

test("IRC progress reports a confirmed model failure even if its error reply is unconfirmed", async () => {
  const { fake, fail, prompts, store, captain } = await setup({
    role: "captain",
    features: { liveProgress: false },
  });

  const user = { nick: "jack", account: "jack" };
  const request = fake.say(user, "#galactica", "@galactica check");
  await until(() => prompts() === 1, 3000, "active prompt");
  fake.holdMessageConfirmation.add("galactica #galactica");
  fail(new BackendFailure("auth", { status: 401, ran: false }));
  await until(
    () =>
      store.jobByEvent(captain.key, `#galactica:${request}`)?.attempts === 1,
    3000,
    "unconfirmed error reply",
  );
  await until(() => progressNotices(fake).length === 2, 3000, "failed notice");
  expect(
    progressNotices(fake).map((m) => m.tags.get("+stargate/progress")),
  ).toEqual(["received", "failed"]);
  expect(progressNotices(fake).at(-1)?.tags.get("+draft/reply")).toBe(request);
});

test("IRC progress reports a known failure stored while the IRC connection was offline", async () => {
  const { fake, fail, prompts, store, captain } = await setup({
    role: "captain",
    features: { liveProgress: false },
    reconnectMinMs: 500,
  });

  const request = fake.say(
    { nick: "jack", account: "jack" },
    "#galactica",
    "@galactica check",
  );

  const job = () => store.jobByEvent(captain.key, `#galactica:${request}`);
  await until(
    () => prompts() === 1 && progressNotices(fake).length === 1,
    3000,
    "active prompt and acknowledgement",
  );

  const connection = fake.clients.find(
    ({ account }) => account === "galactica",
  );

  if (!connection) {
    throw new Error("Missing ship connection");
  }

  connection.socket.end();
  await until(() => !captain.client.registered, 3000, "disconnected");
  fail(new BackendFailure("auth", { status: 401, ran: false }));
  await until(
    () => job()?.status === "responding" && !captain.client.registered,
    3000,
    "model failure stored before reconnect",
  );
  await until(
    () => job()?.status === "done",
    3000,
    "error reply after reconnect",
  );
  await until(
    () =>
      progressNotices(fake).at(-1)?.tags.get("+stargate/progress") === "failed",
    2000,
    "terminal notice after reconnect",
  );
  expect(job()?.attempts).toBe(0);
  expect(prompts()).toBe(1);
  expect(progressNotices(fake).at(-1)?.tags.get("+draft/reply")).toBe(request);
});

test("IRC progress confirms recovered stored replies and leaves interrupted native outcomes open", async () => {
  const { fake, store, captain, startWorker, prompts } = await setup({
    role: "captain",
    deferWorker: true,
  });

  const user = { nick: "jack", account: "jack" };
  const succeeded = fake.say(user, "#galactica", "@galactica check main tank");
  const unknown = fake.say(user, "#galactica", "@galactica check spare tank");
  await until(
    () => store.queueCounts(captain.key).queued === 2,
    3000,
    "persisted requests",
  );

  for (const request of [succeeded, unknown]) {
    const job = store.jobByEvent(captain.key, `#galactica:${request}`);

    if (!job) {
      throw new Error("Missing request");
    }

    expect(store.running(job.id, job.text)).toBe(true);

    if (request === succeeded) {
      store.respond(job.id, ["Stored reply."]);
    }
  }

  startWorker();
  await until(
    () => store.queueCounts(captain.key).done === 2,
    3000,
    "recovery",
  );
  expect(prompts()).toBe(0);
  expect(store.jobByEvent(captain.key, `#galactica:${unknown}`)?.failure).toBe(
    "interrupted",
  );
  expect(
    progressNotices(fake).map((m) => [
      m.tags.get("+draft/reply"),
      m.tags.get("+stargate/progress"),
    ]),
  ).toEqual([[succeeded, "completed"]]);
});

for (const missing of ["message tags", "the request msgid"] as const) {
  test(`IRC progress keeps legacy notices without ${missing}`, async () => {
    const { fake, finish, prompts, store, captain } = await setup({
      role: "captain",
      features: { liveProgress: false },
      ...(missing === "message tags"
        ? {
            caps: [
              "sasl=PLAIN",
              "account-tag",
              "labeled-response",
              "echo-message",
            ],
          }
        : {}),
    });

    fake.say(
      { nick: "jack", account: "jack" },
      "#galactica",
      "@galactica check",
      missing === "the request msgid" ? { msgid: "" } : {},
    );
    await until(() => prompts() === 1, 3000, "active prompt");
    finish();
    await until(() => store.queueCounts(captain.key).done === 1, 3000, "reply");
    expect(progressNotices(fake)).toEqual([]);
    const notices = lineOf(fake.received("galactica"), "NOTICE");
    expect(notices.map((m) => m.params[1])).toEqual(["Checking that now…"]);
    expect(notices[0]?.tags.has("+draft/reply")).toBe(false);
  });
}
