import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { channelStatus } from "../src/app/channel-status";
import { SubspaceApi } from "../src/coordination/fleet/dispatch/api";
import { captain, capturedLog, section } from "./subspace-fixture";

const fleetId = "ee4dcf8d-d483-4846-9a7f-4b2a6898776b";
const route = `http://localhost/api/v1/fleets/${fleetId}/channel-status/reconcile`;
const origin = "http://localhost";

const rear = {
  name: "coordinator",
  rank: "rearAdmiral",
  model: "example",
  socketPath: "/rear/api.sock",
};

const ship = captain("captain-a", { socketPath: "/ship/api.sock" });
const receipt = { changed: false, revision: 1, nextDueAt: null };

function me(agentRank: string) {
  return Response.json({
    userId: "officer",
    kind: "agent",
    agentRank,
    fleetId,
  });
}

test("absent channel status opens no worker and enabled settings require signed sockets", async () => {
  const { log } = capturedLog();
  const agents = section(origin, [captain("example")]);
  expect(agents.channelStatus).toBeUndefined();

  const unexpected = () => {
    throw new Error("disabled worker");
  };

  await Effect.runPromise(channelStatus(agents, unexpected, log));
  expect(() =>
    section(origin, [captain("example")], { channelStatus: {} }),
  ).toThrow();

  for (const intervalMinutes of [0, 1441, 0.1, "1"]) {
    expect(() =>
      section(origin, [rear], { channelStatus: { intervalMinutes } }),
    ).toThrow();
  }
});

test("the fleet lease is independent of ship failures and sends the four-hour policy without chat or work text", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const agents = section(origin, [ship, rear], { channelStatus: {} });
      const { log, lines } = capturedLog();

      const posts: {
        socket: string | undefined;
        url: string;
        body: BodyInit | null | undefined;
      }[] = [];

      let healthy = false;

      const transport = (async (url, init) => {
        const socket = init && "unix" in init ? init.unix : undefined;
        const starbase = socket === rear.socketPath;

        if (url === "http://localhost/api/v1/me") {
          return me(starbase ? "rearAdmiral" : "captain");
        }

        posts.push({ socket, url: String(url), body: init?.body });

        if (starbase) {
          return Response.json({
            ...receipt,
            nextDueAt: "2030-01-01T04:00:00Z",
          });
        }

        return healthy
          ? Response.json(receipt)
          : new Response("sensitive fixture", { status: 409 });
      }) as typeof fetch;

      const worker = yield* Effect.forkChild(
        channelStatus(agents, () => true, log, transport),
      );

      yield* TestClock.adjust("1 second");

      const pairs = [
        {
          socket: rear.socketPath,
          url: route,
          body: '{"intervalMinutes":240}',
        },
        { socket: "/ship/api.sock", url: route, body: "{}" },
      ];

      expect(posts).toEqual(pairs);
      yield* TestClock.adjust("1 minute");
      expect(posts).toEqual([...pairs, ...pairs]);
      healthy = true;
      yield* TestClock.adjust("1 minute");
      expect(posts).toEqual([...pairs, ...pairs, ...pairs]);
      expect(lines.filter((line) => line.includes("unavailable"))).toHaveLength(
        1,
      );
      expect(lines.filter((line) => line.includes("reconciled"))).toHaveLength(
        1,
      );
      expect(lines.join(" ")).not.toContain("sensitive fixture");
      yield* Fiber.interrupt(worker);
      yield* TestClock.adjust("8 hours");
      expect(posts).toHaveLength(6);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("each tick revalidates the signed identity and closing the gate prevents a write after lookup", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const agents = section(origin, [rear], {
        channelStatus: { intervalMinutes: 30 },
      });

      const { log } = capturedLog();
      let open = true;
      let reads = 0;
      const posts: unknown[] = [];

      const transport = (async (_url, init) => {
        if (init?.method === "GET") {
          reads++;

          if (reads === 3) {
            open = false;
          }

          return me(reads === 2 ? "captain" : "rearAdmiral");
        }

        posts.push(init?.body);

        return Response.json(receipt);
      }) as typeof fetch;

      yield* Effect.forkChild(
        channelStatus(agents, () => open, log, transport),
      );
      yield* TestClock.adjust("5 minutes");
      expect(reads).toBe(3);
      expect(posts).toEqual(['{"intervalMinutes":30}']);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("unrecognised receipts and unavailable routes never count as successful updates", async () => {
  for (const response of [
    Response.json({ changed: true }),
    Response.json({ ...receipt, revision: 0 }),
    Response.json({ ...receipt, nextDueAt: "not a date" }),
    new Response(null, { status: 404 }),
  ]) {
    const client = new SubspaceApi({
      socketPath: rear.socketPath,
      fetch: Object.assign(async () => response, { preconnect() {} }),
    });

    await expect(
      client.reconcileChannelStatus(fleetId, 240, new AbortController().signal),
    ).rejects.toThrow();
  }
});

test("a dispatch bearer connection cannot publish a channel status", async () => {
  const client = new SubspaceApi({
    baseUrl: origin,
    tokenEnv: "UNUSED",
    headersEnv: {},
  });

  await expect(
    client.reconcileChannelStatus(fleetId, 240, new AbortController().signal),
  ).rejects.toThrow("signing socket");
});
