import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { openStore } from "../src/app/open-store";
import { fixtureRoot } from "./fixture-root";

const captain = { key: "ship", account: "lead", pin: "ses_1" };
const rear = { key: "command", account: "chief", pin: "ses_2" };
const route = { captain, rear, channel: "#command" };
const minute = 60_000;

test("a check-in survives restart, admits other work and escalates once", async () => {
  const dir = await mkdtemp(join(fixtureRoot(), "irc-timer-"));
  const path = join(dir, "queue.sqlite");
  let store = openStore(path);

  try {
    store.ircTimers.register(route);
    store.ircTimers.change("ship", "1", { op: "set", minutes: 1 }, 0);
    store.ircTimers.change("ship", "1", { op: "set", minutes: 2 }, 0);
    store.enqueue({
      botKey: "ship",
      eventId: "human",
      conversation: "ordinary",
      channel: "#ship",
      thread: "root",
      text: "hello",
      user: "human",
    });
    expect(store.ready("ship", 1, 1, true)[0]?.eventId).toBe("human");
    store.close();
    store = openStore(path);
    store.ircTimers.register(route);
    expect(store.ready("ship", minute - 1, 5)).toHaveLength(1);
    const wake = store.ready("ship", minute, 5)[1];

    if (!wake) {
      throw new Error("Missing check-in");
    }

    expect(
      store.ircTimers.allowed("ship", wake.eventId, "#command", "lead"),
    ).toBe(true);
    expect(
      store.ircTimers.allowed("ship", wake.eventId, "#other", "lead"),
    ).toBe(false);
    expect(store.ready("command", 11 * minute - 1, 5)).toHaveLength(0);
    expect(store.ready("command", 11 * minute, 5)[0]?.text).toContain("lead");
    expect(store.ready("command", 50 * minute, 5)).toHaveLength(1);
    store.ircTimers.change("ship", "2", { op: "cancel" });
    expect(store.ready("command", 51 * minute, 5)).toHaveLength(0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("replacing or acknowledging the reminder stops escalation and changed pins cannot inherit it", () => {
  const store = openStore(":memory:");

  try {
    store.ircTimers.register(route);
    expect(() =>
      store.ircTimers.change("ship", "private", { op: "set", note: "private" }),
    ).toThrow();
    expect(() =>
      store.ircTimers.change("command", "other", { op: "set" }),
    ).toThrow();
    store.ircTimers.change("ship", "1", { op: "set", minutes: 1 }, 0);
    const wake = store.ready("ship", minute, 1)[0];

    if (!wake) {
      throw new Error("Missing timer");
    }

    store.ircTimers.change("ship", "2", { op: "set", minutes: 20 }, minute);
    expect(store.ready("command", 11 * minute, 5)).toHaveLength(0);
    expect(store.ready("ship", 11 * minute, 5)).toHaveLength(0);
    store.ircTimers.register({
      ...route,
      captain: { ...captain, pin: "ses_new" },
    });
    expect(
      store.ircTimers.allowed("ship", wake.eventId, "#command", "lead"),
    ).toBe(false);
    expect(store.ready("ship", 22 * minute, 5)).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("a check-in awaiting rejoin does not block a request in another room", () => {
  const store = openStore(":memory:");

  try {
    store.ircTimers.register(route);
    store.ircTimers.change("ship", "1", { op: "set", minutes: 1 }, 0);
    const wake = store.ready("ship", minute, 1, true)[0];

    if (!wake) {
      throw new Error("Missing check-in");
    }

    store.ircTimers.defer("ship", wake.eventId, minute);
    store.enqueue({
      botKey: "ship",
      eventId: "human",
      conversation: "ordinary",
      channel: "#ship",
      thread: "root",
      text: "hello",
      user: "human",
    });
    expect(store.ready("ship", minute + 1, 1, true)[0]?.eventId).toBe("human");
    expect(store.ready("ship", minute + 3000, 1, true)[0]?.eventId).toBe(
      wake.eventId,
    );
  } finally {
    store.close();
  }
});
