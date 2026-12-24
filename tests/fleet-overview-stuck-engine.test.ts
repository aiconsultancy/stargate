import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { OpenCodeBackend } from "../src/backends/opencode/opencode";
import { backendSchema, configSchema } from "../src/config";
import type { ApiV1Config } from "../src/observability/dashboard/api/v1/features";
import { diffEvents } from "../src/observability/dashboard/api/v1/diff";
import { createApiV1Source } from "../src/observability/dashboard/api/v1/projection";
import { startApiV1Server } from "../src/observability/dashboard/api/v1/server";
import { apiToken } from "../src/observability/dashboard/api/v1/token";
import type { V1Fleet } from "../src/observability/dashboard/api/v1/types";
import { dashboardHandler } from "../src/observability/dashboard/dashboard";
import type { FleetView } from "../src/observability/dashboard/dashboard-model";
import {
  type DashboardShip,
  dashboardSource,
} from "../src/observability/dashboard/dashboard-source";
import { identity } from "./fixtures";

// Stub OpenCode engines behind the real OpenCode backend, the real dashboard
// Source, projection, dashboard route and Fleet API server. A stuck engine
// Accepts the connection and never answers, as one whose checkout makes Git
// Hang does. The installer allows /api/fleet five seconds per try; AICD's
// Updater allows /api/v1/fleet eight.

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
}, 30_000);

const status = { members: [], total: 0, truncated: false };

/** An engine that answers the crew plugin's RPCs, or, while stuck, nothing. */
async function engine(initiallyStuck: boolean) {
  const state = { stuck: initiallyStuck };
  const held = new Set<Socket>();

  const healthy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const method = new URL(request.url).pathname.split("/").at(-1);

      const { input } = (await request.json()) as {
        input: { taskText?: string };
      };

      if (method === "status") {
        return Response.json({ output: status });
      }

      if (method === "fleetStatus") {
        return Response.json({
          output: {
            status,
            metadata: { projectDirectory: "/ship", contexts: [] },
            ...(input.taskText && { taskText: input.taskText }),
          },
        });
      }

      return Response.json(
        { error: { type: "rpc.method_not_found" } },
        { status: 404 },
      );
    },
  });

  const open = new Set<Socket>();

  const front = createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));

    if (state.stuck) {
      held.add(socket);
      socket.on("close", () => held.delete(socket));
      socket.on("error", () => {});

      return;
    }

    const upstream = Bun.connect({
      hostname: "127.0.0.1",
      port: healthy.port ?? 0,
      socket: {
        data: (_peer, chunk) => {
          socket.write(chunk);
        },
        close: () => {
          socket.end();
        },
        error: () => {
          socket.destroy();
        },
      },
    });

    // A refused upstream, as during teardown, closes the front socket.
    const refused = () => {
      socket.destroy();
    };

    socket.on("data", (chunk) => {
      upstream.then((peer) => {
        peer.write(chunk);
      }, refused);
    });
    socket.on("close", () => {
      upstream.then((peer) => {
        peer.end();
      }, refused);
    });
    socket.on("error", () => {});
  });

  await new Promise<void>((resolve) => {
    front.listen(0, "127.0.0.1", resolve);
  });

  const address = front.address();
  const port = typeof address === "object" && address ? address.port : 0;

  cleanup.push(async () => {
    for (const socket of open) {
      socket.destroy();
    }

    await new Promise((resolve) => front.close(resolve));
    await healthy.stop(true);
  });

  return { state, url: `http://127.0.0.1:${port}/`, held };
}

/** A fleet of Teams captains on stub engines, the first the rear admiral. */
async function fleet(stuck: readonly boolean[], broken?: number) {
  const engines = await Promise.all(stuck.map((each) => engine(each)));

  const ids = engines.map((_, index) =>
    index ? `captain-${index}` : "admiral",
  );

  const config: ApiV1Config = Schema.decodeUnknownSync(configSchema)({
    bots: [],
    teams: engines.map((each, index) => ({
      id: ids[index],
      botClientId: `24651ef6-55ec-47a2-87bf-695f094ee7d${index}`,
      tenantId: "70baf6be-37eb-4532-8000-f71944694e71",
      socketPath: `/local/socket-${index}`,
      access: { users: ["edb029d2-beff-4c27-808f-eadd1aa996f9"] },
      backend: { type: "opencode", url: each.url, directory: `/ship-${index}` },
      ...(index === 0 && {
        fleetPolicy: {
          role: "rear_admiral",
          humanAccounts: ["operator"],
          assignedCheckout: "/ship-0",
          capabilities: ["dispatch"],
        },
      }),
    })),
  });

  const statusReads: ReturnType<typeof spyOn<OpenCodeBackend, "crewStatus">>[] =
    [];

  const ships: DashboardShip[] = (config.teams ?? []).map((entry) => {
    const settings = Schema.decodeUnknownSync(backendSchema)(entry.backend);

    if (settings.type !== "opencode") {
      throw new Error("Invalid backend fixture");
    }

    const backend = new OpenCodeBackend(settings);
    cleanup.push(() => backend.close());
    statusReads.push(spyOn(backend, "crewStatus"));

    // A backend that fails before crew() can handle it, as no RPC does.
    if (statusReads.length - 1 === broken) {
      Object.defineProperty(backend, "crewStatus", {
        get() {
          throw new Error("Unexpected backend failure");
        },
      });
    }

    return {
      bot: {
        id: entry.id,
        backend: entry.backend,
        concurrency: entry.concurrency,
        turnTimeoutMs: entry.turnTimeoutMs,
      },
      identity,
      key: entry.id,
      backend,
      transport: {
        kind: "teams",
        tenantId: entry.tenantId,
        botClientId: entry.botClientId,
      },
    };
  });

  const shutdown = new AbortController();
  const counts = { queued: 0, running: 0, responding: 0, done: 0, failed: 0 };

  const store = {
    queueCounts: () => counts,
    recentJobs: () => [],
    transcript: { sessionIDs: () => [], ownsSession: () => false },
  };

  const cron = { report: () => [], recentRuns: () => [] };

  const dashboard = dashboardSource(ships, store, cron, Date.now, {
    fleetSignal: shutdown.signal,
  });

  const warnings: unknown[][] = [];

  const handler = dashboardHandler({
    source: dashboardSource(ships, store, cron),
    html: "<!doctype html><title>Fleet</title>",
    signal: shutdown.signal,
    log: {
      warn: (...entry: unknown[]) => {
        warnings.push(entry);
      },
    },
  });

  const dataDirectory = await mkdtemp(join(tmpdir(), "stargate-stuck-"));
  cleanup.push(() => rm(dataDirectory, { recursive: true, force: true }));

  const reservation = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null),
  });

  const listen = `127.0.0.1:${reservation.port}`;
  await reservation.stop(true);

  const server = await startApiV1Server({
    config: { listen, fleetName: "Example fleet" },
    dataDirectory,
    source: createApiV1Source({
      config: () => config,
      dashboard,
      git: async () => null,
      pullRequest: () => null,
    }),
    diff: diffEvents,
    gateway: {
      version: "1.2.3",
      opencodeVersion: async () => null,
      startedAt: 1,
    },
    signal: shutdown.signal,
  });

  cleanup.push(() => server.stop());
  // Last in, first out: release stuck reads before the server drains.
  cleanup.push(() => {
    shutdown.abort();

    for (const each of engines) {
      for (const socket of each.held) {
        socket.destroy();
      }
    }
  });

  const token = await apiToken(dataDirectory);

  /** The installer's read: GET /api/fleet on the dashboard socket, 5 s. */
  async function overview() {
    const started = performance.now();

    const response = await handler(
      new Request("http://stargate/api/fleet", {
        signal: AbortSignal.timeout(30_000),
      }),
    );

    const ms = performance.now() - started;

    return {
      status: response.status,
      ms,
      body:
        response.status === 200 ? ((await response.json()) as FleetView) : null,
    };
  }

  /** AICD's updater's read: GET /api/v1/fleet with the operator token, 8 s. */
  async function apiFleet() {
    const started = performance.now();

    const response = await fetch(new URL("/api/v1/fleet", server.url), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });

    const ms = performance.now() - started;

    return {
      status: response.status,
      ms,
      body:
        response.status === 200 ? ((await response.json()) as V1Fleet) : null,
    };
  }

  /** Engineer_update.py ready(): ships == captains, an admiral, not stale. */
  const updaterReady = (body: V1Fleet | null) =>
    body !== null &&
    body.ships.length === engines.length - 1 &&
    Boolean(body.admiral) &&
    !body.overviewStale;

  return {
    engines,
    ids,
    overview,
    apiFleet,
    updaterReady,
    handler,
    statusReads,
    warnings,
  };
}

const healthyCrew = { total: 0, busy: 0, people: { total: 0, busy: 0 } };

/** Both routes, read at once, as the installer and the updater read them. */
async function readBoth(stuck: readonly boolean[]) {
  const fixture = await fleet(stuck);

  const [installer, updater] = await Promise.all([
    fixture.overview(),
    fixture.apiFleet(),
  ]);

  return { ...fixture, installer, updater };
}

function expectShips(
  { ids, installer, updater }: Awaited<ReturnType<typeof readBoth>>,
  stuck: readonly boolean[],
) {
  // Clearly within the installer's and Engineer's five seconds per request.
  expect(installer.status).toBe(200);
  expect(installer.ms).toBeLessThan(4000);
  expect(updater.status).toBe(200);
  expect(updater.ms).toBeLessThan(4000);

  // /api/fleet: every ship, crew null where the engine did not answer.
  expect(installer.body?.ships.map(({ id }) => id).toSorted()).toEqual(
    ids.toSorted(),
  );

  for (const [index, id] of ids.entries()) {
    expect(installer.body?.ships.find((ship) => ship.id === id)?.crew).toEqual(
      stuck[index] ? null : healthyCrew,
    );
  }

  // /api/v1/fleet: every captain under ships, the rear admiral as admiral.
  expect(updater.body?.admiral?.id).toBe("admiral");
  expect(updater.body?.overviewStale).toBeUndefined();
  expect(
    updater.body?.ships.map(({ id, available, error }) => ({
      id,
      available,
      error,
    })),
  ).toEqual(
    ids
      .slice(1)
      .map((id, index) =>
        stuck[index + 1]
          ? { id, available: false, error: "Crew status unavailable." }
          : { id, available: true, error: undefined },
      ),
  );
}

test("normal case: every engine answers, both routes unchanged", async () => {
  const stuck = [false, false, false, false];
  const read = await readBoth(stuck);
  expectShips(read, stuck);
  expect(read.installer.ms).toBeLessThan(1000);
  expect(read.updater.ms).toBeLessThan(1000);
  expect(read.updaterReady(read.updater.body)).toBe(true);
}, 30_000);

test("one stuck captain: both routes answer in time and ready() passes", async () => {
  const stuck = [false, false, true, false];
  const read = await readBoth(stuck);
  expectShips(read, stuck);

  // Engineer_update.py ready(): ships == captains, an admiral, not stale.
  expect(read.updater.body?.ships).toHaveLength(3);
  expect(Boolean(read.updater.body?.admiral)).toBe(true);
  expect(Boolean(read.updater.body?.overviewStale)).toBe(false);
  expect(read.updaterReady(read.updater.body)).toBe(true);
}, 30_000);

test("several stuck captains: officers' limits do not add up", async () => {
  const stuck = [false, true, true, true, false];
  const read = await readBoth(stuck);
  expectShips(read, stuck);
  expect(read.updaterReady(read.updater.body)).toBe(true);
}, 30_000);

test("every engine stuck, the rear admiral's too: both routes still answer", async () => {
  const stuck = [true, true, true];
  const read = await readBoth(stuck);
  expectShips(read, stuck);
}, 30_000);

test("the rear admiral's engine stuck: ready() passes, the admiral shows no state", async () => {
  const stuck = [true, false, false];
  const read = await readBoth(stuck);
  expectShips(read, stuck);

  // V1Captain has no availability field: the updater cannot see it.
  expect(read.updaterReady(read.updater.body)).toBe(true);
  expect(
    read.installer.body?.ships.find(({ id }) => id === "admiral")?.crew,
  ).toBeNull();
}, 30_000);

test("an engine that recovers is shown with its state again", async () => {
  const stuck = [false, true, false];
  const fixture = await fleet(stuck);
  const first = await fixture.apiFleet();
  const firstOverview = await fixture.overview();
  expect(
    first.body?.ships.find(({ id }) => id === "captain-1")?.available,
  ).toBe(false);
  expect(
    firstOverview.body?.ships.find(({ id }) => id === "captain-1")?.crew,
  ).toBeNull();

  const engine = fixture.engines[1];

  if (!engine) {
    throw new Error("Missing engine");
  }

  engine.state.stuck = false;

  for (const socket of engine.held) {
    socket.destroy();
  }

  const overview = await fixture.overview();
  expect(
    overview.body?.ships.find(({ id }) => id === "captain-1")?.crew,
  ).toEqual(healthyCrew);

  // The Fleet API's shared sample refreshes on a later read.
  let recovered = false;

  for (let attempt = 0; attempt < 10 && !recovered; attempt++) {
    const next = await fixture.apiFleet();
    expect(next.ms).toBeLessThan(4000);
    recovered =
      next.body?.ships.find(({ id }) => id === "captain-1")?.available === true;
  }

  expect(recovered).toBe(true);
}, 60_000);

/** The signal /api/fleet gave the stuck engine's crew status read. */
const statusSignal = (reads: { mock: { calls: unknown[][] } } | undefined) =>
  reads?.mock.calls.at(-1)?.[1] as AbortSignal | undefined;

test("a stuck engine's read is aborted at the officer's deadline", async () => {
  const fixture = await fleet([false, true]);
  const answer = await fixture.overview();
  expect(answer.status).toBe(200);
  expect(statusSignal(fixture.statusReads[1])?.aborted).toBe(true);
}, 30_000);

test("a cancelled overview's engine read ends by the officer's deadline", async () => {
  const fixture = await fleet([false, true]);
  const caller = new AbortController();
  const started = performance.now();

  const pending = fixture.handler(
    new Request("http://stargate/api/fleet", { signal: caller.signal }),
  );

  const engine = fixture.engines[1];

  while (engine && engine.held.size === 0) {
    await Bun.sleep(10);
  }

  const signal = statusSignal(fixture.statusReads[1]);
  expect(signal?.aborted).toBe(false);
  caller.abort();
  await pending;

  // The dashboard route has never watched request.signal; the officer's
  // Deadline now ends the engine read instead of the twenty-second one.
  expect(signal?.aborted).toBe(true);
  expect(performance.now() - started).toBeLessThan(4000);
}, 30_000);

test("an unexpected error is still logged and answered 502, as on main", async () => {
  const fixture = await fleet([false, false], 1);
  const answer = await fixture.overview();

  expect(answer.status).toBe(502);
  expect(fixture.warnings).toEqual([
    [{ route: "fleet" }, "Dashboard source failed"],
  ]);
}, 30_000);
