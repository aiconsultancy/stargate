import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { Schema } from "effect";
import { ircSchema } from "../src/config";
import { initialBriefingPrefix } from "../src/coordination/fleet/fleet-source";
import { openStore } from "../src/app/open-store";
import {
  flockCommand,
  setDefaultLockCommandForTests,
} from "../src/lib/unix-socket";
import { IrcShip } from "../src/transports/irc/ship";
import { FakeIrcServer, lineOf, until } from "./irc-fixture";
import {
  StubApi,
  captain,
  enrolled,
  ownership,
  privateDirectory,
  removeDirectories,
  section,
} from "./subspace-fixture";
import { officerSocket, runGateway } from "./subspace-runtime-fixture";

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }

  await removeDirectories();
  setDefaultLockCommandForTests(flockCommand);
});

test("recovery and routing changes can resume an unsubmitted briefing but cannot replay a started one", () => {
  const store = openStore(":memory:");
  cleanup.push(() => store.close());
  const eventId = initialBriefingPrefix + "ab".repeat(32);

  const input = {
    eventId,
    botKey: "irc-first",
    conversation: "first",
    channel: "#example-ship",
    thread: eventId,
    user: "captain-a",
    text: "Publish your initial channel status",
    deferDelivery: true,
  };

  const enqueue = (route: typeof input) =>
    store.admission.enqueueInitialBriefing(route, () => store.enqueue(route));

  expect(enqueue(input)).toBe(true);
  const first = store.queuedJob(input.botKey, eventId);

  if (!first) {
    throw new Error("Missing initial briefing");
  }

  expect(store.running(first.id)).toBe(true);
  store.recover(input.botKey);
  expect(store.queuedJob(input.botKey, eventId)).toEqual({
    id: first.id,
    status: "queued",
  });

  const next = { ...input, botKey: "irc-second", conversation: "second" };
  expect(enqueue(next)).toBe(true);
  expect(store.queuedJob(input.botKey, eventId)).toBeNull();
  expect(
    store.admission.running(first.id, input.text, undefined, input.botKey),
  ).toBe(false);
  expect(store.queuedJob(next.botKey, eventId)).toEqual({
    id: first.id,
    status: "queued",
  });
  expect(
    store.admission.running(first.id, next.text, undefined, next.botKey),
  ).toBe(true);
  store.started(first.id);
  store.recover(next.botKey);
  expect(store.queuedJob(next.botKey, eventId)).toEqual({
    id: first.id,
    status: "responding",
  });
  expect(enqueue(input)).toBe(false);
});

test("the initial briefing retries a signed recheck and settles once across IRC registration changes", async () => {
  if (ownership.lockCommand) {
    setDefaultLockCommandForTests(ownership.lockCommand);
  }

  const stub = new StubApi();
  cleanup.push(() => stub.stop());

  const socketPath = await officerSocket();
  const userId = crypto.randomUUID();
  const fleetId = crypto.randomUUID();
  const shipId = crypto.randomUUID();
  const status = `/api/v1/fleets/${fleetId}/channel-status`;

  const fence = {
    baseRevision: 1,
    audienceVersion: "fixture",
    workVersion: "one",
  };

  let renewals = 0;
  let recheckFailures = 0;

  stub.handler = (request) => {
    switch (request.path) {
      case "/api/v1/agents/enrol":
        return enrolled(request);
      case "/api/v1/me":
        return Response.json({
          kind: "agent",
          agentRank: "captain",
          userId,
          shipId,
          ship: "captain-a-ship",
          fleet: "aurora",
          agentName: "captain-a",
          fleetId,
        });
      case `${status}?shipId=${shipId}`:
        if (renewals > 0 && recheckFailures === 0) {
          recheckFailures++;

          return new Response(null, { status: 503 });
        }

        return Response.json({
          ...fence,
          confirmed: false,
          current: { generated: true },
          history: [{ generated: false }],
          issueReferences: [],
          actions: [],
        });
      case `${status}/reconcile`: {
        const renewed = !request.body.includes('"beginTurn":true');

        if (renewed) {
          renewals++;
        }

        return Response.json({
          ...fence,
          changed: renewed,
          revision: 1,
          nextDueAt: null,
        });
      }

      default:
        return new Response(null, { status: 404 });
    }
  };

  const fakeIrc = () => {
    const fake = new FakeIrcServer({
      accounts: { "captain-a": "test-password" },
    }).start();

    cleanup.push(() => fake.stop());

    return fake;
  };

  // Both servers are listening so that the restarted registration uses a different port.
  const firstIrc = fakeIrc();
  const secondIrc = fakeIrc();
  expect(secondIrc.port).not.toBe(firstIrc.port);

  const config = section(
    stub.url,
    [captain("captain-a", { registration: "captain-a", socketPath })],
    { channelStatus: {} },
  );

  const prompts: string[] = [];
  const directory = await privateDirectory();

  const start = (port: number) =>
    runGateway(
      cleanup,
      config,
      directory,
      {
        irc: [
          Schema.decodeUnknownSync(ircSchema)({
            id: "example-ship",
            server: { host: "127.0.0.1", port, tls: false },
            account: "captain-a",
            passwordEnv: "EXAMPLE_IRC_PASSWORD",
            channels: ["#example-ship"],
            access: {
              channelRequests: "nick-mention",
              allowedAccounts: ["member"],
            },
            backend: {
              type: "opencode",
              url: "http://localhost:4096",
              directory: "/workspace",
              sessionID: "ses_example",
            },
          }),
        ],
      },
      {
        async backend() {
          return {
            sessionID: "ses_example",
            async createSession() {
              return "ses_example";
            },
            async prompt(_session, text) {
              prompts.push(text);

              return "This output must remain private.";
            },
            async close() {},
          };
        },
        irc: (config, store, log, options) =>
          IrcShip.create(config, store, log, {
            ...options,
            env: { EXAMPLE_IRC_PASSWORD: "test-password" },
          }),
      },
    );

  const first = await start(firstIrc.port);
  expect(first.outcome).toBe("started");

  const db = new Database(join(directory, "stargate.sqlite"), {
    readonly: true,
  });

  cleanup.push(() => db.close());

  const jobs = () =>
    db
      .query<
        { id: number; status: string; attempts: number; started: number },
        []
      >(
        "SELECT id,status,attempts,started FROM jobs WHERE eventId GLOB 'stargate-initial-briefing-*'",
      )
      .all();

  await until(() => jobs()[0]?.attempts === 1, 3000, "deferred signed recheck");
  const pending = jobs()[0];

  if (!pending) {
    throw new Error("Missing deferred initial briefing");
  }

  expect(pending).toMatchObject({ status: "queued", started: 0 });
  expect(prompts).toHaveLength(0);
  await until(
    () => jobs()[0]?.status === "done",
    5000,
    "durable initial briefing settlement",
  );
  expect(jobs()).toEqual([
    { id: pending.id, status: "done", attempts: 1, started: 1 },
  ]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(
    "Initial channel status request from Stargate. No human approval.",
  );
  expect(prompts[0]).toContain("Publish your initial channel status");
  expect(first.lines.join("\n")).not.toContain(
    "Channel status check failed before work",
  );
  await first.stop();
  const second = await start(secondIrc.port);
  expect(second.outcome).toBe("started");
  await until(
    () =>
      second.lines.some((line) => line.includes("Channel status reconciled")),
    3000,
    "completed renewal after restart",
  );
  await second.stop();

  expect(jobs()).toHaveLength(1);
  expect(prompts).toHaveLength(1);
  expect(recheckFailures).toBe(1);
  expect(
    stub.requests
      .filter(({ path }) => path === `${status}/reconcile`)
      .map(({ body }) => JSON.parse(body)),
  ).toEqual([
    {
      expectedOfficerId: userId,
      expectedFleetId: fleetId,
      expectedShipId: shipId,
    },
    { ...fence, beginTurn: true, operationId: expect.any(String) },
    {
      expectedOfficerId: userId,
      expectedFleetId: fleetId,
      expectedShipId: shipId,
    },
  ]);
  expect(lineOf(firstIrc.received("captain-a"), "PRIVMSG")).toHaveLength(0);
  expect(lineOf(secondIrc.received("captain-a"), "PRIVMSG")).toHaveLength(0);
});
