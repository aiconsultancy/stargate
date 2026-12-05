import { expect, onTestFinished, test } from "bun:test";
import { chmod, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AgentBackend,
  PromptSourceContext,
} from "../src/backends/backend";
import { openStore } from "../src/app/open-store";
import { agentDispatchSchema, configSchema } from "../src/config";
import { decodeSettings } from "../src/config/settings-errors";
import {
  type MorningSummaryDestination,
  deliverMorningSummary,
  morningSummaryDestination,
} from "../src/app/morning-summary-delivery";
import { startMorningSummary } from "../src/app/morning-summary";
import { Gateway } from "../src/gateway/gateway";
import { IrcShip } from "../src/transports/irc/ship";
import {
  CAPTAIN_A,
  CAPTAIN_B,
  FLEET,
  INITIATIVE,
  OUTSIDE,
  PROJECT,
  REAR_ADMIRAL,
  silent,
  tempDirectory,
  removeDirectories,
} from "./agent-dispatch-fixture";
import { FakeIrcServer, lineOf, until } from "./irc-fixture";
import { bot, identity } from "./fixtures";

const starbase = "#example-fleet-starbase";
const command = "#example-fleet-command";
const ships = ["#example-a", "#example-b"];
const day = "2026-07-01";
const at = new Date(2026, 6, 1, 8, 30).getTime();
const recent = new Date(at - 60_000).toISOString();
const old = new Date(at - 48 * 60 * 60_000).toISOString();
const eventId = `stargate-morning-summary-${new Date(at).toISOString().slice(0, 10)}`;

const rawDispatch = {
  enabled: true,
  fleet: "example-fleet",
  api: { baseUrl: "https://subspace.example.test", tokenEnv: "DISPATCH_TOKEN" },
  messaging: { registration: "example-admiral", channel: command },
};

function rawRegistration(port: number, denied = false) {
  return {
    id: "example-admiral",
    server: { host: "127.0.0.1", port, tls: false },
    account: "example-admiral",
    passwordEnv: "IRC_PASSWORD",
    channels: [starbase, command, ...ships],
    access: {
      allowedAccounts: ["example-human"],
      ...(denied && { deniedAccounts: ["example-admiral"] }),
    },
    backend: {
      type: "opencode",
      url: "http://localhost:4096",
      directory: "/workspace",
      sessionID: "ses_admiral",
    },
    fleetPolicy: {
      role: "rear_admiral",
      humanAccounts: ["example-human"],
      agentAccounts: ["example-captain-a", "example-captain-b"],
      assignedCheckout: "/workspace",
      capabilities: ["read_code", "subspace"],
    },
  };
}

type Fixture = {
  denyAdmiral?: boolean;
  issue?: boolean;
  decision?: boolean;
  unavailable?: boolean;
  wrongIdentity?: "rank" | "forbidden";
  morningSummary?: false | { timezone: string };
  initiatives?: "active" | "quiet";
  dispatchEnabled?: boolean;
  firstPublicationStatus?: number;
};

async function world(fixture: Fixture = {}) {
  const fake = new FakeIrcServer({
    accounts: { "example-admiral": "irc-pass" },
  }).start();

  const dataDirectory = await tempDirectory();
  const store = openStore(join(dataDirectory, "stargate.sqlite"));
  const workers = new AbortController();

  const socketPath = join(await realpath(dataDirectory), "updates.sock");

  const socket = fixture.initiatives
    ? Bun.serve({
        unix: socketPath,
        fetch: () => new Response(null, { status: 501 }),
      })
    : undefined;

  if (socket) {
    await chmod(socketPath, 0o600);
    onTestFinished(() => {
      void socket.stop(true);
    });
  }

  const config = decodeSettings(configSchema, {
    dataDirectory,
    irc: [rawRegistration(fake.port, fixture.denyAdmiral)],
    agentDispatch: {
      ...rawDispatch,
      enabled: fixture.dispatchEnabled ?? true,
      morningSummary: fixture.initiatives
        ? { scope: "initiative", timezone: "Europe/London", socketPath }
        : fixture.morningSummary,
    },
  });

  const registration = config.irc[0];

  if (!registration) {
    throw new Error("Missing test IRC registration");
  }

  const requests: URL[] = [];
  const writes: { url: string; body: unknown }[] = [];

  const fetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push(url);
      expect(new Headers(init?.headers).get("authorization")).toBe(
        fixture.initiatives ? null : "Bearer synthetic-token",
      );

      if (init?.method === "PUT") {
        writes.push({ url: url.pathname, body: JSON.parse(String(init.body)) });

        if (fixture.firstPublicationStatus && writes.length === 1) {
          return new Response(null, { status: fixture.firstPublicationStatus });
        }

        return Response.json({});
      }

      expect(init?.method).toBe("GET");

      switch (url.pathname) {
        case `/api/v1/fleets/${FLEET}/initiative-daily-update-activity`:
          return Response.json({
            items:
              fixture.initiatives === "active"
                ? [
                    {
                      initiativeId: INITIATIVE,
                      name: "Example initiative",
                      evidence: [
                        {
                          kind: "issue",
                          reference: "TEST-1",
                          title: "Work recorded",
                          state: "Done",
                          occurredAt: recent,
                        },
                      ],
                    },
                  ]
                : [],
            nextAfter: null,
          });
        case "/api/v1/me":
          if (fixture.wrongIdentity === "forbidden") {
            return new Response(null, { status: 403 });
          }

          return Response.json({
            userId: REAR_ADMIRAL,
            kind: "agent",
            agentRank: fixture.wrongIdentity ? "captain" : "rearAdmiral",
            fleetId: FLEET,
          });
        case "/api/v1/fleets/example-fleet":
          return Response.json({
            id: FLEET,
            slug: "example-fleet",
            agents: [
              {
                userId: REAR_ADMIRAL,
                name: "example-admiral",
                rank: "rearAdmiral",
              },
              {
                userId: CAPTAIN_A,
                name: "example-captain-a",
                rank: "captain",
                shipChannel: ships[0],
              },
              {
                userId: CAPTAIN_B,
                name: "example-captain-b",
                rank: "captain",
                shipChannel: ships[1],
              },
            ],
            ships: ships.map((channel) => ({
              name: channel.slice(1),
              channel,
            })),
          });
        case "/api/v1/initiatives":
          return Response.json({ items: [{ id: INITIATIVE, fleetId: FLEET }] });
        case "/api/v1/projects":
          return Response.json({
            items: [{ id: PROJECT, initiativeId: INITIATIVE }],
          });
        case "/api/v1/issues": {
          const scoped = url.searchParams.get("projectIds") === PROJECT;
          const activity = url.searchParams.has("activitySince");

          return Response.json({
            items:
              fixture.issue && scoped && activity
                ? [{ id: "example", updatedAt: recent, lastActivityAt: recent }]
                : [],
          });
        }

        case "/api/v1/decisions": {
          if (fixture.unavailable) {
            return new Response(null, { status: 503 });
          }

          const page = Number(url.searchParams.get("cursor") ?? 0);

          if (page >= (fixture.decision ? 25 : 1)) {
            return Response.json({
              items: [
                {
                  projectId: PROJECT,
                  recordedByUserId: CAPTAIN_A,
                  updatedAt: fixture.decision ? recent : old,
                },
              ],
            });
          }

          // Recent decisions outside this fleet are not activity for Starbase.
          return Response.json({
            items: [
              {
                projectId: OUTSIDE,
                recordedByUserId: "other-agent",
                updatedAt: recent,
              },
            ],
            nextCursor: String(page + 1),
          });
        }

        default:
          throw new Error("Unexpected route");
      }
    },
    { preconnect: fetch.preconnect },
  );

  const ship = await IrcShip.create(registration, store, silent, {
    env: { IRC_PASSWORD: "irc-pass" },
    timing: { intervalMs: 2, burst: 20 },
  });

  const [rear] = ship.registrations;

  if (!rear) {
    throw new Error("Missing test rear admiral");
  }

  const prompts: { text: string; source?: PromptSourceContext["source"] }[] =
    [];

  const backend: AgentBackend = {
    sessionID: "ses_admiral",
    async createSession() {
      return "ses_admiral";
    },
    async prompt(_session, text, _signal, _onText, _onInput, _files, context) {
      prompts.push({
        text,
        ...(context && { source: context.source }),
      });

      return "Morning fleet summary\nExample progress and blockers.";
    },
    async close() {},
  };

  const gateway = new Gateway(
    rear.settings,
    rear.identity,
    store,
    backend,
    rear.delivery,
    silent,
    undefined,
    undefined,
    rear.transport,
  ).work(workers.signal);

  ship.start(() => !workers.signal.aborted);

  onTestFinished(async () => {
    workers.abort();
    await gateway;
    await ship.close();
    fake.stop();
    store.close();
    await removeDirectories();
  });

  await until(
    () =>
      [starbase, command, ...ships].every((channel) =>
        rear.client.inChannel(channel),
      ),
    3000,
    "fleet channels joined",
  );

  const start = (now: number, mirror?: MorningSummaryDestination) =>
    startMorningSummary(
      {
        config: config.agentDispatch,
        irc: config.irc,
        ship: () => ship,
        dataDirectory,
        allowed: () => !workers.signal.aborted,
        log: silent,
        env: { DISPATCH_TOKEN: "synthetic-token" },
        fetch: fetcher,
      },
      store,
      () => now,
      mirror && { route: mirror, records: store.morningSummaries },
    );

  const run = (now: number, mirror?: MorningSummaryDestination) => {
    const controller = new AbortController();
    const running = start(now, mirror)?.run(controller.signal);

    const stop = async () => {
      controller.abort();
      await running;
    };

    onTestFinished(stop);

    return stop;
  };

  const queuePending = () => {
    store.enqueue({
      eventId,
      botKey: rear.key,
      conversation: eventId,
      channel: starbase,
      thread: eventId,
      user: rear.account,
      text: "Previously scheduled summary",
    });
  };

  const posts = () =>
    lineOf(fake.received("example-admiral"), "PRIVMSG").filter(
      ({ params }) => params[0] === starbase,
    );

  return {
    fake,
    start,
    run,
    prompts,
    requests,
    writes,
    posts,
    queuePending,
    post: (text: string) =>
      until(
        () => posts().some(({ params }) => params[1]?.includes(text)),
        5000,
        "summary posted in Starbase",
      ),
    job: (id: string) => store.queuedJob(rear.key, id),
  };
}

test("the Slack destination sends to the configured channel and honours revocation", async () => {
  const registration = bot();

  const dispatch = decodeSettings(agentDispatchSchema, {
    ...rawDispatch,
    morningSummary: {
      destination: {
        type: "slack",
        registration: registration.id,
        channel: "C123",
      },
    },
  });

  const published: string[][] = [];

  const mirror = morningSummaryDestination(dispatch, {
    teams: [],
    slack: () => [{ bot: registration, identity }],
    postSlack: (id, channel, text) => {
      published.push([id, channel, text]);

      return Promise.resolve({ state: "sent" });
    },
  });

  const signal = AbortSignal.timeout(1000);
  expect(await mirror?.send("Briefing", signal)).toEqual({ state: "sent" });
  registration.access.deniedChannels.push("C123");
  expect(await mirror?.send("Briefing", signal)).toEqual({
    state: "refused",
    retryable: false,
  });
  expect(published).toEqual([[registration.id, "C123", "Briefing"]]);
});

test("a revoked briefing does not hold up the next eligible delivery", async () => {
  const store = openStore(":memory:");
  onTestFinished(() => store.close());
  const records = store.morningSummaries;
  const botKey = "summary-bot";
  const binding = "summary-destination";

  for (const user of ["revoked", "eligible"]) {
    const job = {
      botKey,
      eventId: user,
      conversation: user,
      channel: starbase,
      thread: user,
      user,
      text: "Scheduled summary",
    };

    records.admit(job, binding, at + 60_000, () => store.enqueue(job));
    const queued = store.queuedJob(botKey, user);

    if (!queued) {
      throw new Error("Expected queued briefing");
    }

    store.running(queued.id);
    store.respond(queued.id, [user]);
    store.sent(queued.id, 1);
    store.finish(queued.id);
  }

  const delivered: string[] = [];

  const route: MorningSummaryDestination = {
    binding,
    async send(text) {
      delivered.push(text);

      return { state: "sent" };
    },
  };

  const source = {
    botKey,
    allowed: (job: { user: string }) => job.user === "eligible",
  };

  const signal = AbortSignal.timeout(1000);

  await deliverMorningSummary(records, route, source, silent, signal, at);
  await deliverMorningSummary(records, route, source, silent, signal, at);

  expect(delivered).toEqual(["eligible"]);
});

test("the second destination receives the same completed quiet briefing across restarts", async () => {
  const { run, post, posts, prompts, job } = await world();
  const copies: string[] = [];

  const mirror: MorningSummaryDestination = {
    binding: "secondary destination",
    send: (text) => {
      copies.push(text);

      return Promise.resolve({ state: "sent" });
    },
  };

  const expected =
    "Morning fleet summary: no new activity in the last 24 hours.";

  const stop = run(at, mirror);
  await post(expected);
  await until(
    () => job(eventId)?.status === "done",
    3000,
    "Starbase delivery committed",
  );
  await stop();

  const stopAfter = run(at + 60_000, mirror);
  await until(() => copies.length === 1, 2000, "delivered briefing");
  await stopAfter();
  const stopThird = run(at + 120_000, mirror);
  await Bun.sleep(50);
  await stopThird();
  expect(copies).toEqual([expected]);
  expect(posts()).toHaveLength(1);
  expect(prompts).toEqual([]);
});

test("a quiet morning posts directly, skips its own reports and deduplicates a restart", async () => {
  const { fake, run, prompts, requests, post, posts, job } = await world();
  fake.say(
    { nick: "example-admiral", account: "example-admiral" },
    starbase,
    "Yesterday's summary",
    { time: recent, "+stargate/morning-summary": "" },
  );
  fake.say(
    { nick: "example-admiral", account: "example-admiral" },
    starbase,
    "Morning fleet summary: no new activity in the last 24 hours.",
    { time: recent },
  );
  fake.say(
    { nick: "example-captain-a", account: "example-captain-a" },
    "#example-a",
    "Old work",
    { time: old },
  );

  const stop = run(at);
  await post("no new activity in the last 24 hours");
  await until(
    () => job(eventId)?.status === "done",
    3000,
    "fixed reply settled",
  );
  await stop();

  const count = requests.length;
  const restarted = run(at + 60_000);
  await delay(50);
  await restarted();

  expect(prompts).toEqual([]);
  expect(requests).toHaveLength(count);
  expect(
    fake.historyRequests
      .filter(([kind]) => kind === "LATEST")
      .map((parts) => parts[1])
      .toSorted(),
  ).toEqual([starbase, command, ...ships].toSorted());
  expect(posts()).toHaveLength(1);
  expect(posts()[0]?.tags.has("+stargate/morning-summary")).toBe(true);
});

for (const activity of ["irc", "issue", "decision", "admiral"] as const) {
  test(`recent ${activity} activity wakes the rear admiral once with fleet context`, async () => {
    const { fake, run, prompts, post } = await world({
      issue: activity === "issue",
      decision: activity === "decision",
    });

    if (activity === "irc") {
      // Only history contains this request. A history read must not admit it
      // As a separate IRC turn when the original would ordinarily wake.
      const start = fake.history.length;
      fake.say(
        { nick: "example-human", account: "example-human" },
        "#not-joined",
        "Review EXA-42 is blocked",
        { time: recent },
      );
      const entry = fake.history[start];

      if (!entry) {
        throw new Error("Missing synthetic IRC history");
      }

      entry.target = "#example-b";
      entry.line = entry.line.replace("#not-joined", "#example-b");
    }

    if (activity === "admiral") {
      fake.say(
        { nick: "example-admiral", account: "example-admiral" },
        starbase,
        "The fleet is blocked",
        { time: recent },
      );
    }

    run(at);
    await post("Example progress and blockers.");

    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.source).toMatchObject({
      transport: "fleet",
      authority: "agent",
      channel: starbase,
      message: eventId,
    });
    expect(prompts[0]?.text).toContain("Check every ship");
    expect(prompts[0]?.text).toContain("#example-a");
    expect(prompts[0]?.text).toContain("#example-b");

    if (activity === "irc") {
      expect(prompts[0]?.text).toContain("Review EXA-42 is blocked");
    }
  });
}

test("unavailable evidence alone posts a fixed status and never wakes the rear admiral", async () => {
  const { run, prompts, post } = await world({ unavailable: true });

  run(at + 14 * 60_000);
  await post("some activity sources were unavailable");
  expect(prompts).toEqual([]);
});

test.each(["rank", "forbidden"] as const)(
  "tracker identity %s rejection cannot wake the rear admiral",
  async (wrongIdentity) => {
    const { fake, run, prompts, post } = await world({ wrongIdentity });
    fake.say(
      { nick: "example-admiral", account: "example-admiral" },
      starbase,
      "The fleet is blocked",
      { time: recent },
    );

    run(at + 14 * 60_000);
    await post("some activity sources were unavailable");
    expect(prompts).toEqual([]);
  },
);

test("an explicit account denial also blocks scheduled work", async () => {
  const { queuePending, job, prompts, posts, requests, run } = await world({
    denyAdmiral: true,
  });

  run(at);
  queuePending();
  await until(
    () => job(eventId)?.status === "failed",
    3000,
    "queued briefing refused for denied account",
  );

  expect(prompts).toEqual([]);
  expect(posts()).toEqual([]);
  expect(requests).toEqual([]);
});

test("opt-out is inert and an IANA timezone controls the 08:30 window", async () => {
  const disabled = await world({ morningSummary: false });
  expect(disabled.start(at)).toBeUndefined();
  expect(disabled.requests).toEqual([]);
  disabled.queuePending();
  await until(
    () => disabled.job(eventId)?.status === "failed",
    3000,
    "queued briefing refused after opt-out",
  );
  expect(disabled.prompts).toEqual([]);
  expect(disabled.posts()).toEqual([]);

  const lisbon = await world({ morningSummary: { timezone: "Europe/Lisbon" } });
  const localDue = Date.parse(`${day}T07:30:00.000Z`);
  const early = lisbon.run(localDue - 60_000);
  await delay(20);
  await early();

  expect(lisbon.requests).toEqual([]);
  lisbon.run(localDue);
  await lisbon.post("no new activity");
  expect(lisbon.prompts).toEqual([]);
});

test("the API-only initiative schedule can run without a Starbase channel", () => {
  const registration = rawRegistration(12_345);

  const config = decodeSettings(configSchema, {
    irc: [{ ...registration, channels: [command] }],
    agentDispatch: {
      ...rawDispatch,
      morningSummary: {
        scope: "initiative",
        socketPath: "/run/fixture/updates.sock",
      },
    },
  });

  expect(config.agentDispatch?.morningSummary).toEqual({
    scope: "initiative",
    socketPath: "/run/fixture/updates.sock",
  });
});

test("initiative updates run on their own at the local cutoff", async () => {
  const { run, prompts, requests, writes, posts } = await world({
    initiatives: "active",
    dispatchEnabled: false,
  });

  const due = Date.parse("2026-03-29T07:30:00Z");
  const stop = run(due);
  await until(() => writes.length === 1, 2000, "initiative update published");
  await stop();

  const restarted = run(due + 120_000);
  await Bun.sleep(60);
  await restarted();

  const activity = requests.find((url) =>
    url.pathname.endsWith("/initiative-daily-update-activity"),
  );

  expect(activity?.searchParams.get("from")).toBe("2026-03-28T08:30:00.000Z");
  expect(activity?.searchParams.get("through")).toBe(
    "2026-03-29T07:30:00.000Z",
  );
  expect(writes).toEqual([
    {
      url: `/api/v1/initiatives/${INITIATIVE}/daily-updates/2026-03-29`,
      body: {
        from: "2026-03-28T08:30:00.000Z",
        through: "2026-03-29T07:30:00.000Z",
        timeZone: "Europe/London",
      },
    },
  ]);
  expect(prompts).toEqual([]);
  expect(posts()).toEqual([]);
});

test("a quiet initiative starts no turn and publishes no update", async () => {
  const { run, prompts, requests, writes, posts } = await world({
    initiatives: "quiet",
  });

  const stop = run(Date.parse("2026-03-29T07:30:00Z"));
  await until(
    () =>
      requests.some((url) =>
        url.pathname.endsWith("/initiative-daily-update-activity"),
      ),
    2000,
    "initiative activity read",
  );
  await Bun.sleep(40);
  await stop();
  expect(prompts).toEqual([]);
  expect(posts()).toEqual([]);
  expect(writes).toEqual([]);
});

test("initiative updates retry an old delivery and catch up a missed cut-off on restart", async () => {
  const { run, writes, prompts } = await world({
    initiatives: "active",
    firstPublicationStatus: 404,
  });

  const first = run(Date.parse("2026-03-29T07:30:00Z"));
  await until(() => writes.length === 1, 2000, "first attempt received");
  await first();

  const restart = run(Date.parse("2026-03-30T12:00:00Z"));
  await until(
    () => writes.length === 3,
    3000,
    "retry and missed cut-off received",
  );
  await restart();

  expect(writes[1]?.url).toEndWith("/2026-03-30");
  expect(writes[2]).toEqual(writes[0]);
  expect(prompts).toEqual([]);
});
