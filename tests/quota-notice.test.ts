import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { QuotaNotice, startTurnFeedback } from "../src/gateway/quota-notice";
import type { TurnProgress } from "../src/shared/turn-progress";
import { bot } from "./fixtures";

function fixture(afterMs: number) {
  const messages: string[] = [];
  const stop = new AbortController();

  const notice = new QuotaNotice({
    afterMs,
    signal: stop.signal,
    publish: async (text) => {
      messages.push(text);
    },
  });

  return { messages, notice, stop };
}

function quota(at?: number): TurnProgress {
  return {
    stage: "retry",
    observedAt: Date.now(),
    quotaRetry: at === undefined ? {} : { at },
  };
}

test("sends a single usage limit notice with the scheduled UTC retry", () => {
  const f = fixture(0);
  const at = Date.UTC(2099, 6, 8, 15, 20);
  f.notice.observe(quota(at));
  f.notice.observe(quota(at + 60_000));
  f.notice.stop();
  expect(f.messages).toEqual([
    "My model has reached a usage limit. My next retry is scheduled for 2099-07-08 15:20:00 UTC.",
  ]);
});

test("does not invent a retry time", () => {
  const f = fixture(0);
  f.notice.observe(quota());
  f.notice.stop();
  expect(f.messages).toEqual([
    "My model has reached a usage limit. I'm waiting to retry.",
  ]);
});

test("a recovered, disconnected or cancelled request does not send its pending notice", async () => {
  const recovered = fixture(15);
  const disconnected = fixture(15);
  const cancelled = fixture(15);
  recovered.notice.observe(quota());
  disconnected.notice.observe(quota());
  cancelled.notice.observe(quota());
  recovered.notice.observe({ stage: "model", observedAt: Date.now() });
  disconnected.notice.observe({ ...quota(), disconnected: true });
  cancelled.stop.abort();
  await delay(30);
  recovered.notice.stop();
  disconnected.notice.stop();
  cancelled.notice.stop();
  expect(
    recovered.messages.concat(disconnected.messages, cancelled.messages),
  ).toEqual([]);
});

test("does not send a stale quota notice or confuse another retry with quota", () => {
  const f = fixture(0);
  f.notice.observe(quota(Date.now() - 1));
  f.notice.observe({ stage: "retry", observedAt: Date.now() });
  f.notice.stop();
  expect(f.messages).toEqual([]);
});

test("the delay begins with quota evidence even on an already slow request", async () => {
  const f = fixture(20);
  await delay(35);
  f.notice.observe(quota());
  expect(f.messages).toEqual([]);

  await delay(30);
  f.notice.stop();
  expect(f.messages).toHaveLength(1);
});

test("Teams needs no presence for notice delivery and rechecks access", async () => {
  const backend = bot().backend;

  if (backend.type !== "opencode") {
    throw new Error("Expected an OpenCode registration");
  }

  backend.quotaNoticeAfterMs = 0;
  let allowed = false;
  const messages: string[] = [];

  const input = {
    backend,
    transport: "teams" as const,
    job: { channel: "chat", thread: "message" },
    signal: new AbortController().signal,
    mode: undefined,
    request: undefined,
    allowed: () => allowed,
    saveProgress() {},
    delivery: {
      async post(channel: string, thread: string, text: string) {
        expect([channel, thread]).toEqual(["chat", "message"]);
        messages.push(text);
        throw new Error("Unconfirmed delivery");
      },
    },
  };

  const denied = startTurnFeedback(input);
  denied.report?.(quota());
  await denied.close();
  expect(messages).toEqual([]);

  allowed = true;
  const admitted = startTurnFeedback(input);
  admitted.report?.(quota(Infinity));
  admitted.report?.(quota());
  await admitted.close();
  expect(messages).toEqual([
    "My model has reached a usage limit. I'm waiting to retry.",
  ]);
});

test("stopping feedback before the delay ends suppresses the quota notice", async () => {
  const f = fixture(20);
  f.notice.observe(quota());
  f.notice.stop();
  await delay(35);
  expect(f.messages).toEqual([]);
});
