import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { checkStatusBindings } from "../src/config/settings-errors";
import { channelStatus } from "../src/app/channel-status";
import { SubspaceApi } from "../src/coordination/fleet/dispatch/api";
import { captain, capturedLog, section } from "./subspace-fixture";

const fleetId = "ee4dcf8d-d483-4846-9a7f-4b2a6898776b";
const origin = "http://localhost";

const rear = {
  name: "coordinator",
  rank: "rearAdmiral",
  model: "example",
  socketPath: "/rear/api.sock",
};

const ship = captain("captain-a", { socketPath: "/ship/api.sock" });
const receipt = { changed: false, revision: 1, nextDueAt: null };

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

test("the fleet lease runs independently of ship failures, obeys the gate and stops on interruption", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const agents = section(origin, [ship, rear], { channelStatus: {} });
      const { log, lines } = capturedLog();
      const calls: string[] = [];
      let healthy = false;
      let open = true;

      const worker = yield* Effect.forkChild(
        channelStatus(
          agents,
          () => open,
          log,
          async (socket, signal, allowed) => {
            signal.throwIfAborted();
            expect(allowed()).toBe(true);
            calls.push(socket);

            if (!healthy && socket === "/ship/api.sock") {
              throw new Error("sensitive fixture");
            }

            return receipt;
          },
        ),
      );

      const pair = [rear.socketPath, "/ship/api.sock"];
      yield* TestClock.adjust("1 second");
      expect(calls).toEqual(pair);
      yield* TestClock.adjust("1 minute");
      expect(calls).toEqual([...pair, ...pair]);
      healthy = true;
      yield* TestClock.adjust("1 minute");
      expect(calls).toEqual([...pair, ...pair, ...pair]);
      expect(lines.filter((line) => line.includes("unavailable"))).toHaveLength(
        1,
      );
      expect(lines.filter((line) => line.includes("reconciled"))).toHaveLength(
        1,
      );
      expect(lines.join(" ")).not.toContain("sensitive fixture");
      open = false;
      yield* TestClock.adjust("2 minutes");
      expect(calls).toHaveLength(6);
      yield* Fiber.interrupt(worker);
      open = true;
      yield* TestClock.adjust("8 hours");
      expect(calls).toHaveLength(6);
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

test("an ambiguous IRC account needs explicit signed bindings", () => {
  const registrations = [
    { id: "one", account: "CAPTAIN-A" },
    { id: "two", account: "captain-a" },
  ];

  const check = (bindings: Record<string, unknown>) => {
    const issues: [PropertyKey[], string][] = [];

    const agents = section(origin, [{ ...ship, ...bindings }], {
      channelStatus: {},
    });

    checkStatusBindings(agents, registrations, issues);

    return issues.length;
  };

  expect(check({})).toBe(2);
  expect(check({ registration: "one" })).toBe(1);
  expect(check({ statusRegistrations: ["one", "two"] })).toBe(0);
});
