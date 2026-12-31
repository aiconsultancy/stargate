import { afterEach, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import {
  closeFixtures,
  draft,
  fixture,
  fleetId,
  shipId,
} from "./officer-briefing-fixture";

afterEach(closeFixtures);

test("a quiet officer renews once a minute with a signed read every five ticks", async () => {
  const f = await fixture();

  for (let minute = 0; minute < 60; minute++) {
    await f.runtime.renew?.(
      f.socketPath,
      AbortSignal.timeout(3000),
      () => true,
    );
  }

  const requests = f.briefingRequests;
  expect(requests).toHaveLength(84);
  expect(requests.map(({ method }) => method)).toEqual(
    Array.from({ length: 12 }, () => [
      "GET",
      "GET",
      "POST",
      "POST",
      "POST",
      "POST",
      "POST",
    ]).flat(),
  );
  expect(f.sent.map((body) => JSON.parse(body))).toEqual(
    Array.from({ length: 60 }, () => ({
      expectedOfficerId: f.actor.userId,
      expectedFleetId: fleetId,
      expectedShipId: shipId,
    })),
  );

  f.actor.agentName = "renamed-officer";
  await expect(
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true),
  ).rejects.toThrow("Unexpected officer identity.");
  expect(f.sent).toHaveLength(60);
});

test("a quiet renewal rechecks a changed audience even without a new revision", async () => {
  const f = await fixture();

  const renew = () =>
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  await renew();
  f.state.audienceVersion = "rotated";
  expect(await renew()).toMatchObject({
    changed: false,
    audienceVersion: "rotated",
  });
  expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
    "POST",
    "GET",
    "GET",
  ]);
  expect(JSON.parse(await Bun.file(f.file).text()).last.audienceVersion).toBe(
    "rotated",
  );
});

test("a missing renewal fence falls back to signed reads and keeps renewing", async () => {
  const f = await fixture();

  const renew = () =>
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  await renew();
  f.state.posted = async () =>
    Response.json({
      changed: false,
      revision: 1,
      nextDueAt: null,
      baseRevision: 1,
      workVersion: "initial",
    });

  expect(await renew()).toMatchObject({ changed: false });
  expect(await renew()).toMatchObject({ changed: false });
  expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
    "POST",
    "GET",
    "GET",
    "GET",
    "GET",
    "POST",
  ]);
});

test.each([401, 409])(
  "a rejected quiet renewal rechecks authority and revokes its local fence (HTTP %s)",
  async (status) => {
    const f = await fixture();

    const renew = () =>
      f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

    await renew();
    f.state.status = status;

    if (status === 401) {
      f.state.identityStatus = 401;
    } else {
      f.actor.userId = crypto.randomUUID();
    }

    await expect(renew()).rejects.toThrow(
      status === 401 ? "HTTP 401" : "rebind",
    );
    expect(JSON.parse(await Bun.file(f.file).text())).not.toHaveProperty(
      "last",
    );
    expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
      "POST",
      "GET",
    ]);

    await expect(renew()).rejects.toThrow();
    expect(f.sent).toHaveLength(2);
  },
);

test("a transient quiet renewal error forces a checked renewal on the next tick", async () => {
  const f = await fixture();

  const renew = () =>
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  await renew();
  f.state.status = 503;
  await expect(renew()).rejects.toThrow("HTTP 503");
  f.state.status = 200;
  await renew();
  expect(f.briefingRequests.slice(3).map(({ method }) => method)).toEqual([
    "POST",
    "GET",
    "GET",
    "GET",
    "GET",
    "POST",
  ]);
});

test("only an unreported placement requests an initial turn, and its identity survives retries", async () => {
  const f = await fixture();

  const renew = () =>
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  expect((await renew())?.initialBriefing).toBeUndefined();
  f.state.current = null;
  f.state.workVersion = "unreported";
  f.state.history = [{ generated: false }];
  const first = (await renew())?.initialBriefing;
  expect(first).toMatch(/^[0-9a-f]{64}$/u);
  f.state.current = { generated: true };
  expect((await renew())?.initialBriefing).toBe(first);

  await f.runtime.close();
  const runtime = await f.start();
  expect(
    (await runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true))
      ?.initialBriefing,
  ).toBe(first);

  const begin = runtime.turn?.("bridge");
  const turn = new AbortController();
  expect(await begin?.(turn.signal, false, first)).toContain("reconfirm");

  expect(JSON.parse((await f.read()).body)).not.toHaveProperty("history");
  expect((await f.write({ ...draft, workVersion: "unreported" })).status).toBe(
    200,
  );
  expect(JSON.parse(f.sent.at(-1) ?? "{}")).toHaveProperty(
    "briefing.confirmed",
    true,
  );
  turn.abort();

  f.state.current = { generated: false };
  const sent = f.sent.length;
  expect(await begin?.(AbortSignal.timeout(3000), false, first)).toBeNull();
  expect(f.sent).toHaveLength(sent);
});

test.each([false, true])(
  "officer reminder separates the situation from targeted requests (admiral %s)",
  async (admiral) => {
    const f = await fixture(admiral);

    const reminder = await f.runtime.turn?.("bridge")?.(
      AbortSignal.timeout(3000),
    );

    expect(reminder).toContain("situation in headline");
    expect(reminder).toContain("progress and blockers in body");
    expect(reminder).toContain("nextStep with 'Waiting on others'");
    expect(reminder).toContain("Keep asks out of prose");
    expect(reminder).toContain("once in actions");
    expect(reminder).toContain("corrected question with a new ID");
    expect(reminder).toContain("exact issue key");
    expect(reminder).toContain("threadRootId");
    expect(reminder).toContain("linked PR");
    expect(reminder).toContain("presence check briefly");
    expect(f.sent).toHaveLength(1);
  },
);

test("a normal work turn suspends assurance and publishes one signed officer briefing", async () => {
  const f = await fixture();
  expect(f.runtime.turn?.("crew")).toBeUndefined();
  expect(
    await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).toContain("reconfirm");
  expect((await f.read()).status).toBe(200);
  expect((await f.write(draft)).status).toBe(200);
  expect(f.sent.map((x) => JSON.parse(x))).toEqual([
    {
      beginTurn: true,
      operationId: expect.any(String),
      baseRevision: 1,
      workVersion: "initial",
      audienceVersion: "fixture",
    },
    {
      briefing: {
        ...draft,
        workVersion: "initial",
        audienceVersion: "fixture",
      },
    },
  ]);
  expect((await stat(f.file)).mode & 0o777).toBe(0o600);
  expect(f.lines.join("")).not.toContain(draft.headline);
});

test("briefing renewal accepts the signed fleet UUID or slug and refuses a mismatch", async () => {
  for (const fleet of [fleetId, "aurora"]) {
    const f = await fixture(false, fleet);
    await f.runtime.renew?.(
      f.socketPath,
      AbortSignal.timeout(3000),
      () => true,
    );
    expect(f.sent.map((body) => JSON.parse(body))).toEqual([
      {
        expectedOfficerId: f.actor.userId,
        expectedFleetId: fleetId,
        expectedShipId: shipId,
      },
    ]);
  }

  const mismatch = await fixture(false, crypto.randomUUID());
  await expect(
    mismatch.runtime.renew?.(
      mismatch.socketPath,
      AbortSignal.timeout(3000),
      () => true,
    ),
  ).rejects.toThrow("Unexpected officer identity.");
  expect(mismatch.sent).toHaveLength(0);
});

test("a pending request survives restart and cannot cross assignments or be silently dropped", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  expect((await f.write(draft)).status).toBe(503);
  await f.runtime.close();
  const runtime = await f.start();
  f.state.status = 409;
  await expect(runtime.retry?.(f.socketPath)).rejects.toThrow(
    "Briefing changed",
  );
  await expect(runtime.retry?.(f.socketPath)).rejects.toThrow(
    "requires reconciliation",
  );
  expect(f.sent).toHaveLength(2);
  const pending = JSON.parse((await f.read()).body).pending;
  expect(pending.briefing).toEqual(draft);
  expect((await f.write(draft)).status).toBe(503);
  expect(f.sent[0]).toBe(f.sent[1]);
  f.state.status = 200;
  f.state.baseRevision = 2;
  expect(
    (await f.write({ ...draft, baseRevision: 2, replaces: pending.token }))
      .status,
  ).toBe(200);
  expect(JSON.parse((await f.read()).body).pending).toBeUndefined();
});

test("Starbase retries an outage in code with the configured interval", async () => {
  const f = await fixture(true);
  f.state.status = 503;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  f.state.status = 200;
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent.map((x) => JSON.parse(x))).toEqual(
    Array(2).fill({
      beginTurn: true,
      operationId: expect.any(String),
      baseRevision: 1,
      workVersion: "initial",
      audienceVersion: "fixture",
      intervalMinutes: 180,
    }),
  );
  f.state.status = 429;
  expect((await f.write(draft)).status).toBe(503);
  f.state.status = 200;
  await f.runtime.retry?.(f.socketPath);
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent.slice(2).map((x) => JSON.parse(x))).toEqual(
    Array(2).fill({
      intervalMinutes: 180,
      briefing: {
        ...draft,
        workVersion: "initial",
        audienceVersion: "fixture",
      },
    }),
  );
});

test("revoked officer access removes a queued briefing without forwarding it", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write(draft);
  f.actor.userId = crypto.randomUUID();
  expect((await f.read()).status).toBe(503);
  expect(f.sent.length).toBe(1);
  expect((await f.read()).status).toBe(503);
  expect(await Bun.file(f.file).text()).not.toContain(draft.headline);
});

test("an uncertain turn-start cannot invalidate a newer confirmation after restart", async () => {
  const f = await fixture();
  f.state.status = 503;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  await f.runtime.close();
  const runtime = await f.start();
  f.state.baseRevision = 3;
  f.state.status = 409;
  await expect(runtime.retry?.(f.socketPath)).rejects.toThrow(
    "Briefing changed",
  );
  expect(f.sent[0]).toEqual(f.sent[1]);
  await expect(runtime.retry?.(f.socketPath)).rejects.toThrow(
    "fresh signed read",
  );
  expect(f.sent).toHaveLength(2);
  f.state.status = 200;
  expect((await f.read()).status).toBe(200);
  expect(JSON.parse(f.sent[2] ?? "")).toEqual({
    beginTurn: true,
    operationId: expect.any(String),
    baseRevision: 3,
    workVersion: "initial",
    audienceVersion: "fixture",
  });
  await runtime.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(3);
});

test("a change of readers drops private work without submitting to a new audience", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write({
    ...draft,
    confirmed: false,
    headline: "",
    body: "",
    nextStep: "",
  });
  f.state.audienceVersion = "rotated";
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow(
    "audience changed",
  );
  expect(f.sent).toHaveLength(1);
  expect(JSON.parse((await f.read()).body).pending).toBeUndefined();
});

test("bad input cannot replace a queued request or submit private metadata", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write(draft);
  const pending = JSON.parse((await f.read()).body).pending;
  const replacement = { ...draft, replaces: pending.token };
  f.state.status = 200;

  for (const patch of [
    { audienceVersion: "unexpected" },
    { actions: [] },
    { actions: [], resolve: [draft.actions[0]?.id] },
    { actions: [{ ...draft.actions[0], assigneeId: crypto.randomUUID() }] },
    { intervalMinutes: 1 },
    { actions: [{ ...draft.actions[0], unexpected: true }] },
  ]) {
    expect((await f.write({ ...replacement, ...patch })).status).toBe(503);
  }

  expect(JSON.parse((await f.read()).body).pending).toEqual(pending);
  expect(f.sent).toHaveLength(1);
});

test("a conflicting turn-start cannot renew even when the audience changes", async () => {
  const f = await fixture();
  f.state.status = 409;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow(
    "fresh signed read",
  );
  f.state.audienceVersion = "rotated";
  f.state.status = 200;
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow(
    "fresh signed read",
  );
  expect(f.sent).toHaveLength(1);
  expect(
    await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).toContain("reconfirm");
  expect(JSON.parse(f.sent[1] ?? "")).toEqual({
    beginTurn: true,
    operationId: expect.any(String),
    baseRevision: 1,
    workVersion: "initial",
    audienceVersion: "rotated",
  });
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(2);
});

test("the public CLI reads and writes a signed briefing with JSON on stdin", async () => {
  const f = await fixture();

  const cli = async (input?: string) => {
    const cmd = [
      process.execPath,
      "src/main.ts",
      "subspace",
      "briefing",
      "--socket",
      f.socketPath,
    ];

    if (input) {
      cmd.push("--input", "-");
    }

    const child = Bun.spawn(cmd, {
      stdin: input ? Buffer.from(input) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const output = await new Response(child.stdout).text();
    const diagnostic = await new Response(child.stderr).text();
    expect(diagnostic).toBe("");
    expect(await child.exited).toBe(0);

    return JSON.parse(output);
  };

  const current = await cli();
  expect(current.audienceVersion).toBe("fixture");
  expect(current.history).toBeUndefined();
  expect((await cli(JSON.stringify(draft))).changed).toBe(false);
  expect(f.sent.map((entry) => JSON.parse(entry))).toEqual([
    { briefing: draft },
  ]);
}, 15_000);

test("changed work blocks a stale retry but keeps pending requests for reconciliation", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write(draft);
  f.state.status = 200;
  f.state.workVersion = "next";
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow("Stale base");
  const fresh = JSON.parse((await f.read()).body);
  expect(fresh.pending.briefing.actions).toEqual(draft.actions);
  expect(f.sent).toHaveLength(1);
  expect(
    (
      await f.write({
        ...draft,
        workVersion: fresh.workVersion,
        replaces: fresh.pending.token,
      })
    ).status,
  ).toBe(200);
  expect(JSON.parse((await f.read()).body).pending).toBeUndefined();
});

test("a forbidden shared draft can be reconciled as actions without prose", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 403;
  expect((await f.write(draft)).status).toBe(503);
  f.state.status = 200;
  const fresh = JSON.parse((await f.read()).body);
  expect(fresh.pending.briefing.actions).toEqual(draft.actions);
  expect(
    (
      await f.write({
        ...draft,
        headline: "",
        body: "",
        nextStep: "",
        confirmed: false,
        replaces: fresh.pending.token,
      })
    ).status,
  ).toBe(200);
  expect(JSON.parse((await f.read()).body).pending).toBeUndefined();
});

test("an uncertain receipt replays only the exact submission even when a write advanced the fence", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write(draft);
  f.state.status = 200;
  f.state.baseRevision++;
  f.state.workVersion = "next";
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(2);
  expect(f.sent[0]).toBe(f.sent[1]);
  expect(JSON.parse((await f.read()).body).pending).toBeUndefined();
});

test("starting a new turn holds prior drafts for an explicit officer reconciliation", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write(draft);
  f.state.status = 200;
  await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow(
    "requires reconciliation",
  );
  expect(f.sent).toHaveLength(2);
  expect(JSON.parse((await f.read()).body).pending.briefing).toEqual(draft);
});

test("an unbound turn cannot attach to another assignment on retry", async () => {
  const f = await fixture();
  f.state.identityStatus = 503;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  f.actor.shipId = shipId;
  f.actor.userId = crypto.randomUUID();
  f.state.identityStatus = 200;
  // No work or transmission occurred. Recovery must not create a delayed turn.
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(0);
});

test("aborting a queued work turn never sends its turn-start", async () => {
  const f = await fixture();
  const queued = new AbortController();
  const first = f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));
  const second = f.runtime.turn?.("bridge")?.(queued.signal);
  queued.abort();
  await expect(second).rejects.toThrow();
  await first;
  expect(f.sent).toHaveLength(1);
});

test("a revoked signing key purges the pending private draft during a worker retry", async () => {
  const f = await fixture();
  await f.read();
  f.state.status = 503;
  await f.write(draft);
  f.state.identityStatus = 401;
  await expect(f.runtime.retry?.(f.socketPath)).rejects.toThrow("HTTP 401");
  expect(await Bun.file(f.file).text()).not.toContain(draft.headline);
  expect(f.sent).toHaveLength(1);
});

test("a lost turn receipt is retried under the original operation ID after the version advances", async () => {
  const f = await fixture();
  f.state.status = 503;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  f.state.status = 200;
  f.state.baseRevision++;
  f.state.workVersion = "next";
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent[0]).toBe(f.sent[1]);
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent).toHaveLength(2);
});

test("an invalid signed receipt does not admit work or discard the original intent", async () => {
  const f = await fixture();
  f.state.malformed = true;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  f.state.malformed = false;
  await f.runtime.retry?.(f.socketPath);
  expect(f.sent[0]).toBe(f.sent[1]);
});

test("an empty outbox pins its verified officer and assignment across restarts", async () => {
  const f = await fixture();
  f.actor.ship = "different-ship";
  expect((await f.read()).status).toBe(503);
  f.actor.ship = "officer-ship";
  expect((await f.read()).status).toBe(200);
  await f.runtime.close();
  const runtime = await f.start();
  f.actor.shipId = crypto.randomUUID();
  await expect(runtime.retry?.(f.socketPath)).rejects.toThrow("rebind");
  await expect(
    runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  expect((await f.read()).status).toBe(503);
  expect(f.sent).toHaveLength(0);
});

test("separately registered work transports use the designated signing socket", async () => {
  const f = await fixture();

  for (const registration of ["stakeholder", "own-slack"]) {
    expect(
      await f.runtime.turn?.(registration)?.(AbortSignal.timeout(3000)),
    ).toContain("reconfirm");
  }

  expect(f.sent).toHaveLength(2);
  expect(f.runtime.turn?.("other")).toBeUndefined();
});

test("held actions may be discarded locally only when absent on a fresh signed read", async () => {
  const f = await fixture();
  await f.read();
  const id = crypto.randomUUID();

  const merged = {
    ...draft.actions[0],
    id,
    kind: "merge",
    reference: "owner/repo#42",
  };

  f.state.status = 400;
  await f.write({ ...draft, actions: [...draft.actions, merged] });
  const pending = JSON.parse((await f.read()).body).pending;
  const correction = { ...draft, replaces: pending.token, discard: [id] };
  f.state.status = 200;
  f.state.actions = [{ id }];
  expect((await f.write(correction)).status).toBe(503);
  expect(
    (await f.write({ ...correction, discard: [id.toUpperCase()] })).status,
  ).toBe(503);
  f.state.actions = [];
  expect((await f.write({ ...correction, actions: [] })).status).toBe(503);
  expect((await f.write(correction)).status).toBe(200);
  expect(JSON.parse(f.sent[1] ?? "")).toEqual({ briefing: draft });
});

test("a failed preflight after a write does not replay a stale turn or strand renewal", async () => {
  const f = await fixture();
  f.state.advance = true;

  const renew = () =>
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  await f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));
  const cached = async () => JSON.parse(await Bun.file(f.file).text()).last;
  expect(await cached()).toEqual({
    baseRevision: 2,
    workVersion: "next-2",
    audienceVersion: "fixture",
  });
  expect(
    (await f.write({ ...draft, baseRevision: 2, workVersion: "next-2" }))
      .status,
  ).toBe(200);
  expect(await cached()).toEqual({
    baseRevision: 3,
    workVersion: "next-3",
    audienceVersion: "fixture",
  });
  f.state.identityStatus = 503;
  await expect(
    f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000)),
  ).rejects.toThrow("Cannot verify");
  f.state.identityStatus = 200;
  await renew();
  expect(f.sent).toHaveLength(3);
  expect(JSON.parse(f.sent[2] ?? "")).toEqual({
    expectedOfficerId: f.actor.userId,
    expectedFleetId: fleetId,
    expectedShipId: shipId,
  });
  expect(await cached()).toEqual({
    baseRevision: 4,
    workVersion: "next-4",
    audienceVersion: "fixture",
  });
});

test("a failed preflight cannot replace an earlier uncertain transmission or renew over a conflict", async () => {
  const f = await fixture();
  const turn = () => f.runtime.turn?.("bridge")?.(AbortSignal.timeout(3000));
  f.state.status = 503;
  await expect(turn()).rejects.toThrow("Cannot verify");
  f.state.identityStatus = 503;
  await expect(turn()).rejects.toThrow("Cannot verify");
  f.state.identityStatus = 200;
  f.state.status = 409;
  await expect(
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true),
  ).rejects.toThrow("Briefing changed");
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toEqual(f.sent[0]);
});

test("renewals fence the pinned assignment and obey gate closure during signed lookup", async () => {
  for (const admiral of [false, true]) {
    const f = await fixture(admiral);
    await f.read();

    const renew = (allowed = () => true) =>
      f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), allowed);

    let open = true;
    await renew(() => {
      const result = open;
      open = false;

      return result;
    });
    expect(f.sent).toHaveLength(0);
    f.state.status = 409;
    await expect(renew()).rejects.toThrow("Briefing changed");
    expect(JSON.parse(f.sent[0] ?? "")).toEqual({
      expectedOfficerId: f.actor.userId,
      expectedFleetId: fleetId,
      expectedShipId: f.actor.shipId,
      ...(admiral && { intervalMinutes: 180 }),
    });
    f.state.status = 200;
    f.actor.userId = crypto.randomUUID();
    await expect(renew()).rejects.toThrow("rebind");
    expect(f.sent).toHaveLength(1);
  }
});

test("discarding the last held, unregistered action clears only the private queue", async () => {
  const f = await fixture();
  await f.read();
  const id = crypto.randomUUID();

  const merged = {
    ...draft.actions[0],
    id,
    kind: "merge",
    reference: "owner/repo#42",
  };

  const empty = {
    ...draft,
    confirmed: false,
    headline: "",
    body: "",
    nextStep: "",
    actions: [],
  };

  const renew = () =>
    f.runtime.renew?.(f.socketPath, AbortSignal.timeout(3000), () => true);

  f.state.status = 400;
  await f.write({ ...empty, actions: [merged] });
  const pending = JSON.parse((await f.read()).body).pending;
  f.state.status = 200;
  await expect(renew()).rejects.toThrow("requires reconciliation");
  const discard = { ...empty, replaces: pending.token, discard: [id] };
  f.state.actions = [{ id }];
  expect((await f.write(discard)).status).toBe(503);
  f.state.actions = [];
  const result = await f.write(discard);
  expect(JSON.parse(result.body)).toEqual({
    changed: false,
    discarded: true,
    revision: null,
    nextDueAt: null,
  });
  expect(f.sent).toHaveLength(1);
  expect(JSON.parse((await f.read()).body).pending).toBeUndefined();
  await renew();
  expect(f.sent).toHaveLength(2);
  expect(JSON.parse(f.sent[1] ?? "").expectedOfficerId).toBe(f.actor.userId);
});

test("an IRC thread link survives a held request and legacy reconciliation", async () => {
  const f = await fixture();
  await f.read();
  const linked = { ...draft.actions[0], threadRootId: "root_1-A" };
  f.state.status = 503;
  expect((await f.write({ ...draft, actions: [linked] })).status).toBe(503);
  expect(JSON.parse(f.sent[0] ?? "{}").briefing.actions).toEqual([linked]);
  const pending = JSON.parse((await f.read()).body).pending;
  const replacement = { ...draft, replaces: pending.token };
  f.state.status = 200;
  expect(
    (
      await f.write({
        ...replacement,
        actions: [{ ...linked, threadRootId: "other" }],
      })
    ).status,
  ).toBe(503);
  expect(f.sent).toHaveLength(1);
  expect((await f.write(replacement)).status).toBe(200);
  expect(JSON.parse(f.sent.at(-1) ?? "{}").briefing.actions).toEqual([linked]);
});

test("offline replacement preserves the link and retries the latest content", async () => {
  const f = await fixture();
  await f.read();
  const linked = { ...draft.actions[0], threadRootId: "original" };
  f.state.status = 503;
  await f.write({ ...draft, actions: [linked] });
  const { pending } = JSON.parse((await f.read()).body);
  f.state.identityStatus = 503;
  const headline = "Revised while offline";
  const replacement = { ...draft, headline, replaces: pending.token };
  expect((await f.write(replacement)).status).toBe(503);
  f.state.identityStatus = 200;
  const saved = JSON.parse((await f.read()).body).pending;
  expect(saved.briefing.headline).toBe(headline);
  expect(saved.briefing.actions).toEqual([linked]);
  f.state.status = 200;
  await f.runtime.retry?.(f.socketPath);
  expect(JSON.parse(f.sent.at(-1) ?? "{}").briefing).toMatchObject({
    headline,
    actions: [linked],
  });
});

test("only channel asks can carry a bounded IRC root", async () => {
  const f = await fixture();
  await f.read();
  const item = { ...draft.actions[0], threadRootId: "root" };

  for (const patch of [
    { reference: "PROJECT-1" },
    { kind: "merge" },
    { kind: "review" },
    { threadRootId: "" },
    { threadRootId: "#other/root" },
    { threadRootId: "x".repeat(129) },
  ]) {
    expect(
      (await f.write({ ...draft, actions: [{ ...item, ...patch }] })).status,
    ).toBe(503);
  }

  expect(f.sent).toHaveLength(0);
  expect(
    (await f.write({ ...draft, actions: [{ ...item, kind: "question" }] }))
      .status,
  ).toBe(200);
});

test.each([true, false])(
  "a rejected link can recover the signed root (explicit %s)",
  async (explicit) => {
    const f = await fixture();
    await f.read();

    const original = {
      ...draft.actions[0],
      id: "abcabcab-abcd-4abc-8abc-abcabcabcabc",
      threadRootId: "original",
    };

    const registered = { ...original, shipId };
    f.state.actions = [registered];
    f.state.status = 409;
    expect(
      (
        await f.write({
          ...draft,
          actions: [
            {
              ...original,
              id: original.id.toUpperCase(),
              threadRootId: "rejected",
            },
          ],
        })
      ).status,
    ).toBe(503);
    const { pending } = JSON.parse((await f.read()).body);
    f.state.status = 200;
    expect(
      (
        await f.write({
          ...draft,
          replaces: pending.token,
          actions: explicit
            ? [original]
            : [{ ...original, threadRootId: null }],
        })
      ).status,
    ).toBe(200);
    expect(JSON.parse(f.sent.at(-1) ?? "{}").briefing.actions).toEqual([
      original,
    ]);
  },
);

test.each(["merge", "review", "question"])(
  "a valid %s outside chat cannot link an IRC thread",
  async (kind) => {
    const f = await fixture();
    await f.read();

    const action = {
      ...draft.actions[0],
      kind,
      reference: kind === "question" ? "PROJECT-1" : "example/demo#1",
    };

    const request = { ...draft, issueReferences: ["PROJECT-1"] };
    expect(
      (
        await f.write({
          ...request,
          actions: [{ ...action, threadRootId: "root" }],
        })
      ).status,
    ).toBe(503);
    expect((await f.write({ ...request, actions: [action] })).status).toBe(200);
  },
);

test("reconciliation ignores foreign ships and unrelated ledger entries", async () => {
  const f = await fixture();
  await f.read();

  const linked = {
    ...draft.actions[0],
    id: crypto.randomUUID(),
    threadRootId: "owned",
  };

  const foreign = {
    ...linked,
    shipId: crypto.randomUUID(),
    threadRootId: "foreign",
  };

  const other = {
    ...linked,
    id: crypto.randomUUID(),
    shipId,
    threadRootId: "other",
  };

  f.state.actions = [foreign, other];
  f.state.status = 409;
  await f.write({ ...draft, actions: [linked] });
  const { pending } = JSON.parse((await f.read()).body);
  f.state.status = 200;
  const issue = { ...draft.actions[0], id: other.id, reference: "PROJECT-1" };
  expect(
    (
      await f.write({
        ...draft,
        issueReferences: ["PROJECT-1"],
        replaces: pending.token,
        actions: [{ ...linked, threadRootId: null }, issue],
      })
    ).status,
  ).toBe(200);
  expect(JSON.parse(f.sent.at(-1) ?? "{}").briefing.actions).toEqual([
    linked,
    issue,
  ]);
});

test("an unlinked registered request can drop a rejected root", async () => {
  const f = await fixture();
  await f.read();
  const id = crypto.randomUUID();
  const request = { ...draft.actions[0], id };
  const registered = { ...request, shipId };
  f.state.actions = [registered];
  f.state.status = 409;
  await f.write({ ...draft, actions: [{ ...request, threadRootId: "bad" }] });
  const { pending } = JSON.parse((await f.read()).body);
  f.state.status = 200;
  expect(
    (
      await f.write({
        ...draft,
        replaces: pending.token,
        actions: [{ ...request, threadRootId: null }],
      })
    ).status,
  ).toBe(200);
  expect(JSON.parse(f.sent.at(-1) ?? "{}").briefing.actions).toEqual([
    { ...request, threadRootId: null },
  ]);
});
