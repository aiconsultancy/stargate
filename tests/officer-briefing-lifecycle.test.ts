import { callerDisconnected } from "../src/subspace/briefing";
import { afterEach, expect, test } from "bun:test";
import { mkdir, rmdir, stat } from "node:fs/promises";
import { socketRequest } from "../src/subspace/bridge";
import {
  closeFixtures,
  draft,
  fixture,
  path,
} from "./officer-briefing-fixture";

afterEach(closeFixtures);

test("an authenticated escalation persists before admission even behind a stalled lookup", async () => {
  const f = await fixture();
  await f.read();
  const stalled = Promise.withResolvers<Response>();
  f.state.stall = stalled.promise;
  const blocked = f.runtime.retry?.(f.socketPath);
  const urgent = f.runtime.turn?.("bridge");
  const cancelled = AbortSignal.abort();
  await expect(urgent?.(cancelled, true)).rejects.toThrow();
  expect(await Bun.file(f.file + ".urgent").exists()).toBe(false);

  try {
    expect(await urgent?.(AbortSignal.timeout(300), true)).toContain(
      "no approval",
    );
    expect((await stat(f.file + ".urgent")).mode & 0o777).toBe(0o600);
    expect(f.sent).toHaveLength(0);
  } finally {
    f.state.stall = undefined;
    stalled.resolve(Response.json(f.actor));
    await blocked;
  }

  await f.runtime.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(1);
  expect(JSON.parse(f.sent[0] ?? "").beginTurn).toBe(true);
  await f.runtime.close();
  const restarted = await f.start();
  await restarted.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(1);
});

test("failed urgent marker persistence fences renewal until invalidation reaches the API", async () => {
  const f = await fixture();
  await f.read();
  const marker = f.file + ".urgent";
  await mkdir(marker);

  const renew = () =>
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000), true),
  ).rejects.toThrow();
  await expect(renew()).rejects.toThrow();
  expect(f.sent).toHaveLength(0);
  await rmdir(marker);
  await renew();
  expect(JSON.parse(f.sent[0] ?? "").beginTurn).toBe(true);
  expect(JSON.parse(f.sent[1] ?? "").expectedOfficerId).toBe(f.actor.userId);
});

test("overlapping work cannot confirm another registration's unfinished turn", async () => {
  const f = await fixture();
  const first = new AbortController();
  const second = new AbortController();
  await f.runtime.turn?.("stakeholder")?.(first.signal);
  await f.runtime.turn?.("bridge")?.(second.signal);
  await f.read();
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(false);
  first.abort();
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(false);
  second.abort();
  await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(true);
});

test("an initial turn waits for ordinary work without invalidating its confirmation", async () => {
  const f = await fixture();
  f.state.current = null;

  const placement = (
    await f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true)
  )?.initialBriefing;

  expect(placement).toMatch(/^[0-9a-f]{64}$/u);

  const ordinary = new AbortController();
  await f.runtime.turn?.("stakeholder")?.(ordinary.signal);

  const probe = () =>
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000), false, placement);

  expect(await probe()).toBe(false);
  expect(f.sent).toHaveLength(2);
  await f.read();
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(true);
  ordinary.abort();
  f.state.current = { generated: false };

  expect(await probe()).toBeNull();
  expect(f.sent).toHaveLength(3);
});

test("retrying an uncertain initial preflight sends the same signed invalidation", async () => {
  const f = await fixture();
  f.state.current = null;

  const placement = (
    await f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true)
  )?.initialBriefing;

  expect(placement).toMatch(/^[0-9a-f]{64}$/u);

  const first = new AbortController();
  const begin = f.runtime.turn?.("bridge");
  f.state.status = 503;
  expect(await begin?.(first.signal, false, placement)).toBe(false);
  first.abort();
  const unsettled = f.sent.at(-1);
  expect(JSON.parse(unsettled ?? "").beginTurn).toBe(true);

  f.state.status = 200;
  expect(await begin?.(AbortSignal.timeout(3000), false, placement)).toContain(
    "reconfirm",
  );
  expect(f.sent).toHaveLength(3);
  expect(f.sent.at(-1)).toBe(unsettled);
});

test("incompatible initial receipts get one replay and leave renewal fenced after restart", async () => {
  const f = await fixture();
  f.state.current = null;

  const renew = (runtime = f.runtime) =>
    runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  const placement = (await renew())?.initialBriefing;
  expect(placement).toMatch(/^[0-9a-f]{64}$/u);

  f.state.malformed = true;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000), false, placement),
  ).rejects.toThrow("Cannot verify channel status before work");
  expect(f.sent).toHaveLength(3);
  expect(f.sent[2]).toBe(f.sent[1]);
  expect(JSON.parse(f.sent[1] ?? "").beginTurn).toBe(true);

  await f.runtime.close();
  const restarted = await f.start();
  await expect(renew(restarted)).rejects.toThrow(
    "requires a fresh signed read",
  );
  await expect(renew(restarted)).rejects.toThrow(
    "requires a fresh signed read",
  );
  expect(f.sent).toHaveLength(3);
});

test("an intervening 503 and restart preserve an initial operation's malformed receipt limit", async () => {
  const f = await fixture();
  f.state.current = null;

  const renew = (runtime = f.runtime) =>
    runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  const placement = (await renew())?.initialBriefing;
  expect(placement).toMatch(/^[0-9a-f]{64}$/u);

  f.state.posted = async () =>
    f.sent.length === 3
      ? new Response(null, { status: 503 })
      : Response.json({});

  expect(
    await f.runtime.turn?.("bridge")?.(
      AbortSignal.timeout(3000),
      false,
      placement,
    ),
  ).toBe(false);
  expect(f.sent).toHaveLength(3);
  expect(f.sent[2]).toBe(f.sent[1]);
  const operation = JSON.parse(f.sent[1] ?? "");
  expect(operation.beginTurn).toBe(true);
  expect(operation).not.toHaveProperty("initialReceipt");
  expect((await Bun.file(f.file).json()).invalidate).toEqual({
    ...operation,
    initialReceipt: "malformed",
  });

  await f.runtime.close();
  const restarted = await f.start();
  await expect(renew(restarted)).rejects.toThrow("receipt missing or invalid");
  expect(f.sent).toHaveLength(4);
  expect(f.sent[3]).toBe(f.sent[1]);
  expect((await Bun.file(f.file).json()).invalidate).toBe(
    "initial-receipt-exhausted",
  );

  await expect(
    restarted.turn?.("bridge")?.(AbortSignal.timeout(3000), false, placement),
  ).rejects.toThrow("Cannot verify channel status before work");
  await expect(renew(restarted)).rejects.toThrow(
    "requires a fresh signed read",
  );
  expect(f.sent).toHaveLength(4);

  f.state.posted = undefined;
  await expect(
    restarted.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).resolves.toContain("reconfirm");
  expect(f.sent).toHaveLength(5);
  expect(JSON.parse(f.sent[4] ?? "").operationId).not.toBe(
    operation.operationId,
  );
});

test("ordinary work arriving during the initial turn's signed POST can confirm its briefing", async () => {
  const f = await fixture();
  f.state.current = null;

  const placement = (
    await f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true)
  )?.initialBriefing;

  expect(placement).toMatch(/^[0-9a-f]{64}$/u);

  const posted = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<Response>();
  f.state.posted = () => {
    posted.resolve();

    return receipt.promise;
  };

  const initial = f.runtime.turn?.("bridge")?.(
    AbortSignal.timeout(3000),
    false,
    placement,
  );

  await posted.promise;
  const active = new AbortController();
  const ordinary = f.runtime.turn?.("stakeholder")?.(active.signal);

  try {
    f.state.posted = undefined;
    receipt.resolve(
      Response.json({
        baseRevision: f.state.baseRevision,
        workVersion: f.state.workVersion,
        audienceVersion: f.state.audienceVersion,
        revision: 1,
        changed: false,
        nextDueAt: null,
      }),
    );
    expect(await initial).toBe(false);
    expect(await ordinary).toContain("reconfirm");
    await f.read();
    await f.write(draft);
    expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(true);
  } finally {
    active.abort();
  }
});

test("a renewal cannot replay a queued publication after intake closes", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write(draft);
  f.state.status = 200;
  let checks = 0;
  await expect(
    f.runtime.renew?.(
      f.socketPath,
      AbortSignal.timeout(3000),
      () => ++checks === 1,
    ),
  ).rejects.toThrow();
  expect(f.sent).toHaveLength(1);
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(2);
});

test("an escalation during signed lookup fences both fresh and retried confirmations", async () => {
  for (const retry of [false, true]) {
    const f = await fixture();
    await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));

    if (retry) {
      f.state.status = 503;
      await f.write(draft);
      f.state.status = 200;
      f.sent.pop();
    }

    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    f.state.lookup = started.resolve;
    f.state.stall = gate.promise;

    const result = retry
      ? f.runtime.retry?.(f.socketPath)?.catch(() => {})
      : f.write(draft);

    await started.promise;
    await f.runtime.turn?.("stakeholder")?.(AbortSignal.timeout(3000), true);
    f.state.stall = undefined;
    gate.resolve(Response.json(f.actor));
    await result;
    await f.read();
    expect(f.sent.map((s) => JSON.parse(s).beginTurn)).toEqual([true, true]);
    expect(JSON.parse((await f.read()).body).pending.held).toBe(true);
  }
});

test("an escalation while the write is in flight invalidates the acknowledged revision", async () => {
  const f = await fixture();
  await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<Response>();
  f.state.posted = () => {
    started.resolve();

    return gate.promise;
  };

  const caller = new AbortController();

  const writing = socketRequest(
    f.socketPath,
    "POST",
    path,
    {},
    Buffer.from(JSON.stringify(draft)),
    caller.signal,
  );

  await started.promise;
  await f.runtime.turn?.("stakeholder")?.(AbortSignal.timeout(3000), true);
  caller.abort();
  await expect(writing).rejects.toThrow();
  f.state.posted = undefined;
  f.state.baseRevision = 2;
  gate.resolve(
    Response.json({
      baseRevision: 2,
      workVersion: "initial",
      audienceVersion: "fixture",
      revision: 2,
      changed: true,
      nextDueAt: null,
    }),
  );
  await f.runtime.retry?.(f.socketPath);
  expect(JSON.parse(f.sent[2] ?? "")).toMatchObject({
    beginTurn: true,
    baseRevision: 2,
  });
});

test("closed intake leaves a failed turn-start queued without resending", async () => {
  const f = await fixture();
  f.state.status = 503;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow();
  f.state.status = 200;
  let checks = 0;
  await expect(
    f.runtime.renew?.(
      f.socketPath,
      AbortSignal.timeout(3000),
      () => ++checks === 1,
    ),
  ).rejects.toThrow();
  expect(f.sent).toHaveLength(1);
});

test("neither cancelled preflight nor solo escalation retires the overlap fence", async () => {
  const f = await fixture();
  const a = new AbortController();
  const b = new AbortController();
  await f.runtime.turn?.("bridge")?.(a.signal);
  await f.runtime.turn?.("own-slack")?.(b.signal);
  a.abort();
  b.abort();
  const gate = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  f.state.stall = gate.promise;
  f.state.lookup = started.resolve;
  const reading = f.read();
  await started.promise;
  const c = new AbortController();
  const cancelled = f.runtime.turn?.("bridge")?.(c.signal);
  c.abort();
  f.state.stall = undefined;
  gate.resolve(Response.json(f.actor));
  await expect(cancelled).rejects.toThrow();
  await reading;
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(false);
  await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000), true);
  await f.read();
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(false);
});

test("a caller disconnect during lookup holds the draft without publication", async () => {
  const f = await fixture();
  await f.read();
  const gate = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  f.state.stall = gate.promise;
  f.state.lookup = started.resolve;
  const controller = new AbortController();

  const sending = socketRequest(
    f.socketPath,
    "POST",
    path,
    {},
    Buffer.from(JSON.stringify(draft)),
    controller.signal,
  );

  await started.promise;
  controller.abort();
  await expect(sending).rejects.toThrow();
  f.state.stall = undefined;
  const pending = await f.read();
  gate.resolve(Response.json(f.actor));
  expect(JSON.parse(pending.body).pending.held).toBe(true);
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow();
  expect(f.sent).toHaveLength(0);
});

test("shutdown during lookup keeps the unsent draft eligible for restart", async () => {
  const f = await fixture();
  await f.read();
  const gate = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  f.state.stall = gate.promise;
  f.state.lookup = started.resolve;
  const sending = f.write(draft).catch(() => undefined);
  await started.promise;
  const closing = f.runtime.close();
  await sending;
  f.state.stall = undefined;
  gate.resolve(Response.json(f.actor));
  await closing;
  expect(f.sent).toHaveLength(0);
  const resumed = await f.start();
  await resumed.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(1);
  expect(JSON.parse(f.sent[0] ?? "").briefing.headline).toBe(draft.headline);
});

test("an urgent fence survives a same-version conflict and restart until ordinary admission", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 409;
  const urgent = new AbortController();
  await f.runtime.turn?.("bridge")?.(urgent.signal, true);
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow();
  urgent.abort();
  f.state.status = 200;
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent[0]).toBe(f.sent.at(-1));
  await f.runtime.close();
  const resumed = await f.start();
  await f.read();
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(false);
  await resumed.turn?.("bridge")?.(AbortSignal.timeout(3000));
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(true);
});

test("a cancelled overlapping preflight fences an interrupted draft on restart", async () => {
  const f = await fixture();
  await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(10_000));
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<Response>();
  f.state.stall = gate.promise;
  f.state.lookup = started.resolve;
  const sending = f.write(draft).catch(() => undefined);
  await started.promise;
  const second = new AbortController();

  const turn = f.runtime
    .turn?.("stakeholder")?.(second.signal)
    .catch(() => undefined);

  second.abort();
  const closing = f.runtime.close();
  await sending;
  f.state.stall = undefined;
  gate.resolve(Response.json(f.actor));
  await turn;
  await closing;
  const resumed = await f.start();
  await expect(resumed.retry?.(f.socketPath)).rejects.toThrow(
    "requires reconciliation",
  );
  expect(f.sent).toHaveLength(1);
});

test("resumption survives a transient authority failure after ordinary publication", async () => {
  const f = await fixture();
  await f.read();
  const urgent = new AbortController();
  await f.runtime.turn?.("bridge")?.(urgent.signal, true);
  urgent.abort();
  await f.runtime.retry?.(f.socketPath);
  await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));
  await f.write(draft);
  f.state.identityStatus = 401;
  await f.read();
  f.state.identityStatus = 200;
  await f.runtime.close();
  await f.start();
  await f.read();
  await f.write(draft);
  expect(JSON.parse(f.sent.at(-1) ?? "").briefing.confirmed).toBe(true);
});

test("only shutdown before caller disconnection allows unsent draft replay", () => {
  for (const disconnectFirst of [true, false]) {
    const shutdown = new AbortController();
    const disconnected = new AbortController();
    const caller = AbortSignal.any([shutdown.signal, disconnected.signal]);

    if (disconnectFirst) {
      disconnected.abort();
    }

    shutdown.abort(new Error("Officer proxy stopped."));
    disconnected.abort();
    expect(callerDisconnected(caller, shutdown.signal)).toBe(disconnectFirst);
  }
});

test("renewal and retry preserve an interrupted overlap across restart", async () => {
  for (const renewal of [true, false]) {
    const f = await fixture();
    await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(10_000));
    f.state.status = 503;
    await f.write(draft);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    const worker = new AbortController();

    if (renewal) {
      f.state.stall = gate.promise;
      f.state.lookup = started.resolve;
    } else {
      f.state.posted = () => {
        started.resolve();

        return gate.promise;
      };
    }

    const replay = renewal
      ? f.runtime.renew?.(f.socketPath, worker.signal, () => true)
      : f.runtime.retry?.(f.socketPath);

    await started.promise;
    const second = new AbortController();

    const turn = f.runtime
      .turn?.("stakeholder")?.(second.signal)
      .catch(() => undefined);

    second.abort();
    worker.abort();
    gate.resolve(new Response(null, { status: 503 }));
    await expect(replay).rejects.toThrow();
    await turn;
    await f.runtime.close();
    f.state.stall = undefined;
    f.state.posted = undefined;
    f.state.status = 200;
    const resumed = await f.start();
    const before = f.sent.length;
    await expect(resumed.retry?.(f.socketPath)).rejects.toThrow(
      "requires reconciliation",
    );
    expect(f.sent).toHaveLength(before);
  }
});
