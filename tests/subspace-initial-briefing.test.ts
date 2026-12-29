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
  expect(enqueue({ ...input, channel: "#example-new-home" })).toBe(false);
  store.recover(input.botKey);
  expect(store.queuedJob(input.botKey, eventId)).toEqual({
    id: first.id,
    status: "queued",
  });

  const next = { ...input, botKey: "irc-second", conversation: "second" };
  expect(enqueue(next)).toBe(true);
  expect(store.queuedJob(input.botKey, eventId)).toBeNull();
  expect(store.admission.running(first.id, input.text, undefined, input)).toBe(
    false,
  );
  expect(store.queuedJob(next.botKey, eventId)).toEqual({
    id: first.id,
    status: "queued",
  });
  expect(store.admission.running(first.id, next.text, undefined, next)).toBe(
    true,
  );
  store.started(first.id);
  store.recover(next.botKey);
  expect(store.queuedJob(next.botKey, eventId)).toEqual({
    id: first.id,
    status: "responding",
  });
  expect(enqueue(input)).toBe(false);
});

function truncatedReceipt() {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"baseRevision":'));
    },
    async pull(controller) {
      await Bun.sleep(100);
      controller.error(new Error("Fixture broke the receipt stream"));
    },
  });

  return new Response(body, {
    headers: { "content-type": "application/json" },
  });
}

const scenarios = [
  "port change",
  "home change",
  "truncated receipt",
  "clean partial receipt",
] as const;

async function checkInitialBriefing(scenario: (typeof scenarios)[number]) {
  if (ownership.lockCommand) {
    setDefaultLockCommandForTests(ownership.lockCommand);
  }

  const stub = new StubApi();
  cleanup.push(() => stub.stop());

  const socketPath = await officerSocket();
  const cleanPartial = scenario === "clean partial receipt";
  const brokenReceipt = cleanPartial || scenario === "truncated receipt";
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
  const renewalRequests: string[] = [];
  let recheckFailures = 0;
  const confirmations: string[] = [];
  let holdRenewal: ReturnType<typeof Promise.withResolvers<void>> | undefined;

  stub.handler = async (request) => {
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
        if (!brokenReceipt && renewals > 0 && recheckFailures === 0) {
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
          renewalRequests.push(request.body);
          await holdRenewal?.promise;
        } else {
          confirmations.push(request.body);

          if (brokenReceipt && confirmations.length === 1) {
            recheckFailures++;

            return cleanPartial
              ? new Response('{"baseRevision":', {
                  headers: { "content-type": "application/json" },
                })
              : truncatedReceipt();
          }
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

  const start = (port: number, channel = "#example-ship") =>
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
            channels: [channel],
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

  await until(
    () =>
      cleanPartial ? jobs()[0]?.status === "done" : jobs()[0]?.attempts === 1,
    3000,
    "retried briefing preflight",
  );
  const pending = jobs()[0];

  if (!pending) {
    throw new Error("Missing deferred initial briefing");
  }

  if (!cleanPartial) {
    expect(pending).toMatchObject({ status: "queued", started: 0 });
    expect(prompts).toHaveLength(0);
  }

  let active = first;

  if (scenario === "home change") {
    await first.stop();
    holdRenewal = Promise.withResolvers<void>();

    try {
      active = await start(firstIrc.port, "#example-new-home");
      expect(active.outcome).toBe("started");
      await until(
        () =>
          db
            .query<{ channel: string }, [number]>(
              "SELECT channel FROM jobs WHERE id=?",
            )
            .get(pending.id)?.channel === "#example-new-home",
        3000,
        "updated same-key route before the signed renewal completes",
      );
    } finally {
      holdRenewal.resolve();
    }
  }

  await until(
    () => jobs()[0]?.status === "done",
    5000,
    "durable initial briefing settlement",
  );
  expect(jobs()).toEqual([
    {
      id: pending.id,
      status: "done",
      attempts: cleanPartial ? 0 : 1,
      started: 1,
    },
  ]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(
    "Initial channel status request from Stargate. No human approval.",
  );
  expect(prompts[0]).toContain("Publish your initial channel status");
  expect([...first.lines, ...active.lines].join("\n")).not.toContain(
    "Channel status check failed before work",
  );
  await active.stop();

  if (scenario === "port change") {
    const second = await start(secondIrc.port);
    expect(second.outcome).toBe("started");
    await until(
      () =>
        second.lines.some((line) => line.includes("Channel status reconciled")),
      3000,
      "completed renewal after restart",
    );
    await second.stop();
  }

  expect(jobs()).toHaveLength(1);
  expect(prompts).toHaveLength(1);
  expect(recheckFailures).toBe(1);
  expect(renewals).toBe(brokenReceipt ? 1 : 2);

  for (const body of renewalRequests) {
    expect(JSON.parse(body)).toEqual({
      expectedOfficerId: userId,
      expectedFleetId: fleetId,
      expectedShipId: shipId,
    });
  }

  expect(JSON.parse(confirmations[0] ?? "{}")).toEqual({
    ...fence,
    beginTurn: true,
    operationId: expect.any(String),
  });
  expect(confirmations).toHaveLength(brokenReceipt ? 2 : 1);

  if (brokenReceipt) {
    expect(confirmations[1]).toBe(confirmations[0]);
  }

  expect(lineOf(firstIrc.received("captain-a"), "PRIVMSG")).toHaveLength(0);
  expect(lineOf(secondIrc.received("captain-a"), "PRIVMSG")).toHaveLength(0);
}

test.each(scenarios)(
  "the initial briefing retries quietly and settles once through a %s",
  checkInitialBriefing,
);
