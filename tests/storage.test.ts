import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { lockInstance } from "../src/app/runtime";
import { openStore } from "../src/app/open-store";
import { fixtureRoot } from "./fixture-root";
import {
  JobTransitionRefused,
  type Store,
  TranscriptConflict,
} from "../src/gateway/store";

test("state survives reopening and exclusive lock prevents two owners", async () => {
  const directory = await mkdtemp(join(fixtureRoot(), "stargate-test-"));

  try {
    const path = join(directory, "stargate.sqlite");
    const lock = lockInstance(join(directory, "lock.sqlite"));

    try {
      expect(() => lockInstance(join(directory, "lock.sqlite"))).toThrow(
        "already using",
      );
    } finally {
      lock.close();
    }

    const reopenedLock = lockInstance(join(directory, "lock.sqlite"));
    reopenedLock.close();
    const store = openStore(path);
    store.enqueue({
      eventId: "event",
      botKey: "bot",
      conversation: "thread",
      channel: "C123",
      thread: "1.000",
      user: "U123",
      text: "hello",
    });
    store.saveSession("thread", "session");
    store.close();
    const reopened = openStore(path);

    try {
      expect(reopened.session("thread")).toBe("session");
      expect(reopened.ready("bot", 0, 1)[0]?.text).toBe("hello");
      expect(reopened.ready("other-bot", 0, 1)).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration preserves old jobs and accepted Stop survives database reopen", async () => {
  const directory = await mkdtemp(join(fixtureRoot(), "stargate-cancel-"));
  const path = join(directory, "stargate.sqlite");

  try {
    const initial = openStore(path);
    initial.enqueue({
      eventId: "event",
      botKey: "bot",
      conversation: "thread",
      channel: "C123",
      thread: "1.000",
      user: "U123",
      text: "Original prompt",
    });
    initial.saveSession("thread", "session");
    initial.savePreview(1, 0, "2.000");
    initial.close();
    // Recreate the pre-feature schema without discarding existing rows.
    const legacy = new Database(path);
    legacy.exec("ALTER TABLE jobs DROP COLUMN cancel_requested");
    legacy.close();
    const migrated = openStore(path);
    expect(migrated.ready("bot", 0, 1)[0]?.text).toBe("Original prompt");
    migrated.running(1);
    expect(
      migrated.cancel("bot", {
        id: 1,
        user: "U123",
        channel: "C123",
        thread: "1.000",
        ts: "2.000",
      }),
    ).toBe(true);
    migrated.close();
    const reopened = openStore(path);

    try {
      expect(reopened.transcript.interruptedSessions("bot")).toEqual([
        "session",
      ]);
      reopened.recover("bot");
      expect(reopened.ready("bot", 0, 1)[0]?.response).toContain(
        "stop request",
      );
      expect(reopened.session("thread")).toBe("session");
      expect(reopened.previews(1)).toEqual([{ part: 0, ts: "2.000" }]);
      expect(reopened.running(1)).toBe(false);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function queued(store: Store, eventId = "event") {
  store.enqueue({
    eventId,
    botKey: "bot",
    conversation: `thread-${eventId}`,
    channel: "C123",
    thread: "1.000",
    user: "U123",
    text: "hello",
  });
  const job = store.queuedJob("bot", eventId);

  if (!job) {
    throw new Error("missing job");
  }

  return job.id;
}

test("captain reply waits migrate, survive restart and expire without blocking later work", async () => {
  const directory = await mkdtemp(join(fixtureRoot(), "stargate-reply-"));
  const path = join(directory, "state.sqlite");

  try {
    const initial = openStore(path);
    const id = queued(initial);
    initial.captainCursor("bot", "pin");
    const from = initial.baselineCaptain("bot", "pin", "start");
    initial.close();
    const legacy = new Database(path);
    legacy.exec(
      "DROP INDEX jobs_waiting_reply; ALTER TABLE jobs DROP COLUMN reply_wait_until",
    );
    legacy.close();
    const migrated = openStore(path);
    expect(migrated.running(id, "hello", "pin")).toBe(true);
    migrated.saveInput("bot", id, "prompt", "pin");

    const later = {
      botKey: "bot",
      sessionID: "pin",
      from,
      cursor: "later",
      owner: null,
      replies: [],
    };

    const replyWaitUntil = Date.now() + 30_000;
    expect(() =>
      migrated.respond(id, [], "history", { captain: later, replyWaitUntil }),
    ).toThrow(TranscriptConflict);
    expect(migrated.captainCursor("bot", "pin")).toEqual(from);
    migrated.respond(id, [], "history", { replyWaitUntil, outcome: "delayed" });
    migrated.finish(id);
    migrated.close();
    const resumed = openStore(path);

    try {
      expect(resumed.requestProgress("bot", id)[0]?.stage).toBe("delayed");
      expect(() => resumed.appendCaptainTranscript(later)).toThrow(
        TranscriptConflict,
      );
      expect(resumed.captainCursor("bot", "pin")).toEqual(from);
      const expired = new Database(path);
      expired.exec("UPDATE jobs SET reply_wait_until=1");
      expired.close();
      expect(resumed.appendCaptainTranscript(later)).toBe(true);
      expect(resumed.captainCursor("bot", "pin").cursor).toBe("later");
    } finally {
      resumed.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a reply is stored only for a running job", () => {
  const store = openStore(":memory:");

  try {
    const id = queued(store);
    expect(() => store.respond(id, ["early"])).toThrow(JobTransitionRefused);
    expect(store.jobStatus("bot", id)).toBe("queued");
    expect(store.running(id)).toBe(true);
    expect(store.respond(id, ["reply"])).toEqual(["reply"]);
    // A second reply cannot replace a stored one, also after delivery.
    expect(() => store.respond(id, ["again"])).toThrow(JobTransitionRefused);
    expect(store.finish(id)).toBe(true);
    expect(() => store.respond(id, ["late"])).toThrow(JobTransitionRefused);
    expect(store.jobStatus("bot", id)).toBe("done");
    expect(store.transcript.replies("bot", "thread-event")).toEqual([
      ["reply"],
    ]);
  } finally {
    store.close();
  }
});

test("only a stored reply is finished; a queued job can only fail", () => {
  const store = openStore(":memory:");

  try {
    const id = queued(store);
    expect(store.finish(id)).toBe(false);
    expect(store.jobStatus("bot", id)).toBe("queued");
    store.running(id);
    expect(store.finish(id)).toBe(false);
    expect(store.finish(id, "failed")).toBe(false);
    expect(store.jobStatus("bot", id)).toBe("running");
    store.respond(id, ["reply"]);
    expect(store.finish(id)).toBe(true);
    // Finished is final for `finish`.
    expect(store.finish(id, "failed")).toBe(false);
    expect(store.jobStatus("bot", id)).toBe("done");
    // Access removed before the turn: the queued request fails.
    const refused = queued(store, "refused");
    expect(store.finish(refused, "failed")).toBe(true);
    expect(store.jobStatus("bot", refused)).toBe("failed");
  } finally {
    store.close();
  }
});

test("the delivery cursor and retry apply only to a stored reply", () => {
  const store = openStore(":memory:");

  try {
    const id = queued(store);
    const row = () => store.ready("bot", Number.MAX_SAFE_INTEGER, 1)[0];
    expect(store.sent(id, 1)).toBe(false);
    expect(store.retry(id, 5)).toBe(false);
    store.running(id);
    expect(store.sent(id, 1)).toBe(false);
    expect(store.retry(id, 5)).toBe(false);
    store.respond(id, ["one", "two"]);
    // Past the last chunk is refused; the cursor never moves back.
    expect(store.sent(id, 3)).toBe(false);
    expect(store.sent(id, 1)).toBe(true);
    expect(store.sent(id, 0)).toBe(false);
    expect(row()).toMatchObject({ sent: 1, attempts: 0 });
    expect(store.retry(id, 5)).toBe(true);
    expect(row()).toMatchObject({ sent: 1, attempts: 1 });
    expect(store.sent(id, 2)).toBe(true);
    store.finish(id);
    expect(store.sent(id, 2)).toBe(false);
    expect(store.retry(id, 5)).toBe(false);
  } finally {
    store.close();
  }
});

test("access retries cannot requeue submitted input or rewind a reply", () => {
  const store = openStore(":memory:");

  try {
    const id = queued(store);
    expect(store.admission.deferUnsubmitted(id, 1, "queued")).toBe(true);
    expect(store.running(id)).toBe(true);
    expect(store.admission.deferUnsubmitted(id, 2, "queued")).toBe(false);
    expect(store.admission.deferUnsubmitted(id, 2, "running")).toBe(true);
    expect(store.ready("bot", 2, 1)[0]).toMatchObject({
      status: "queued",
      attempts: 2,
    });
    expect(store.running(id)).toBe(true);
    store.started(id);
    expect(store.admission.deferUnsubmitted(id, 3, "running")).toBe(false);
    store.respond(id, ["done"]);
    expect(store.admission.deferUnsubmitted(id, 3, "running")).toBe(false);
    expect(store.retry(id, 3)).toBe(true);
    expect(store.ready("bot", 3, 1)[0]).toMatchObject({
      status: "responding",
      attempts: 3,
    });
    const exhausted = queued(store, "exhausted");

    for (let i = 0; i < 7; i++) {
      expect(store.admission.deferUnsubmitted(exhausted, 4, "queued")).toBe(
        true,
      );
    }

    expect(store.admission.deferUnsubmitted(exhausted, 4, "queued")).toBe(
      false,
    );
  } finally {
    store.close();
  }
});
