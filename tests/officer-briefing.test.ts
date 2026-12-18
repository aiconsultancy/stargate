import { socketRequest } from "../src/subspace/bridge";
import { afterEach, expect, test } from "bun:test";
import { mkdir, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { startSubspaceAgents } from "../src/subspace/start";
import {
  ENROLMENT_TOKEN,
  StubApi,
  bearer,
  captain,
  capturedLog,
  enrolled,
  overSocket,
  ownership,
  privateDirectory,
  removeDirectories,
  section,
} from "./subspace-fixture";

const path = "/stargate/briefing";
const fleetId = crypto.randomUUID();
const shipId = crypto.randomUUID();
const root = `/api/v1/fleets/${fleetId}/channel-status`;
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }

  await removeDirectories();
});

async function fixture(admiral = false) {
  const stub = new StubApi();
  cleanup.push(() => stub.stop());
  const socketPath = join(await privateDirectory("sg-"), "a.sock");
  const dataDirectory = await privateDirectory();
  const { log, lines } = capturedLog();
  const name = "officer";

  const config = section(
    stub.url,
    [
      admiral
        ? {
            name,
            rank: "rearAdmiral",
            model: "example",
            registration: "bridge",
            socketPath,
          }
        : captain(name, {
            socketPath,
            statusRegistrations: ["stakeholder", "own-slack"],
          }),
    ],
    { channelStatus: { intervalMinutes: 180 } },
  );

  const actor = {
    kind: "agent",
    fleet: "aurora",
    ship: admiral ? null : "officer-ship",
    agentName: name,
    agentRank: admiral ? "rearAdmiral" : "captain",
    userId: crypto.randomUUID(),
    fleetId,
    shipId: admiral ? null : shipId,
  };

  const state = {
    status: 200,
    identityStatus: 200,
    malformed: false,
    advance: false,
    stall: undefined as Promise<Response> | undefined,
    lookup: undefined as (() => void) | undefined,
    posted: undefined as (() => Promise<Response>) | undefined,
    actions: [] as { id: string }[],
    baseRevision: 1,
    workVersion: "initial",
    audienceVersion: "fixture",
  };

  const sent: string[] = [];
  stub.handler = (request) => {
    if (request.path === "/api/v1/agents/enrol") {
      return enrolled(request);
    }

    if (!bearer(request)) {
      return new Response(null, { status: 401 });
    }

    if (request.path === "/api/v1/me") {
      state.lookup?.();

      return (
        state.stall ?? Response.json(actor, { status: state.identityStatus })
      );
    }

    if (request.path === (admiral ? root : root + "?shipId=" + shipId)) {
      return Response.json({
        baseRevision: state.baseRevision,
        workVersion: state.workVersion,
        audienceVersion: state.audienceVersion,
        confirmed: false,
        history: [{ headline: "previous" }],
        issueReferences: [],
        actions: state.actions,
      });
    }

    if (request.path === root + "/reconcile" && request.method === "POST") {
      sent.push(request.body);

      if (state.posted) {
        return state.posted();
      }

      if (state.status !== 200) {
        return new Response(null, { status: state.status });
      }

      if (state.advance) {
        state.baseRevision++;
        state.workVersion = "next-" + state.baseRevision;
      }

      return Response.json({
        baseRevision: state.baseRevision,
        workVersion: state.workVersion,
        audienceVersion: state.audienceVersion,
        revision: 1,
        changed: false,
        nextDueAt: state.malformed ? "bad" : null,
      });
    }

    return new Response(null, { status: 404 });
  };

  const start = async () => {
    const runtime = await startSubspaceAgents({
      config,
      log,
      dataDirectory,
      ownership,
      env: { SUBSPACE_ENROLMENT: ENROLMENT_TOKEN },
      irc: [{ id: "bridge", account: name }],
    });

    cleanup.push(() => runtime.close());

    return runtime;
  };

  const runtime = await start();

  return {
    runtime,
    start,
    state,
    sent,
    actor,
    lines,
    socketPath,
    file: join(dataDirectory, "subspace-agents", name + ".briefing.json"),
    read: () => overSocket(socketPath, "GET", path),
    write: (body: unknown) =>
      overSocket(socketPath, "POST", path, {}, JSON.stringify(body)),
  };
}

const draft = {
  workVersion: "initial",
  audienceVersion: "fixture",
  baseRevision: 1,
  headline: "Ready for review",
  body: "Two changes passed.",
  nextStep: "Publish on approval.",
  confirmed: true,
  issueReferences: [],
  actions: [
    {
      id: crypto.randomUUID(),
      kind: "approval",
      assigneeId: crypto.randomUUID(),
      reference: "channel",
      title: "Approve this plan",
    },
  ],
};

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
