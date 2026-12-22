import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffEvents } from "../src/observability/dashboard/api/v1/diff";
import {
  type V1Engineer,
  readEngineer,
  installedEngineer,
  statusFile,
} from "../src/observability/dashboard/api/v1/engineer";
import { startApiV1Server } from "../src/observability/dashboard/api/v1/server";
import { apiToken } from "../src/observability/dashboard/api/v1/token";
import type {
  ApiV1Source,
  V1Fleet,
} from "../src/observability/dashboard/api/v1/types";

import {
  flockCommand,
  setDefaultLockCommandForTests,
} from "../src/lib/unix-socket";
import { ownership } from "./subspace-fixture";

beforeAll(() => {
  if (ownership.lockCommand) {
    setDefaultLockCommandForTests(ownership.lockCommand);
  }
});

afterAll(() => setDefaultLockCommandForTests(flockCommand));

const at = 1_700_000_000;
const commit = "1".repeat(40);
const key = "2".repeat(64);

const snapshot = {
  version: 1,
  at,
  error: null,
  fleet: "example-fleet",
  components: {
    gateway: {
      running: commit,
      desired: null,
      proposed: commit,
      drift: "unknown",
    },
  },
  health: { state: "failing", at, ok: false, failing: ["check-one"] },
  activeRun: { id: 2, key, state: "held", since: null },
  lastRun: { id: 1, key, state: "restored", failure: null, at },
  recent: [{ id: 1, key, state: "restored", at }],
  releaseHolds: [{ targetDigest: key, failures: 3, nextAllowed: at }],
  window: { open: false, next: null },
  paused: { by: "control", until: null },
  pendingDecisions: ["D-00001-TEST"],
  rollout: {
    key,
    state: "halted",
    wave: 0,
    role: "coordinator",
    targets: [{ target: "example-fleet", state: "failed" }],
  },
  nextUpdate: { plan: 1, state: "deciding" },
  reports: { queued: 0, uncertain: 1 },
  redacted: 0,
  truncated: false,
} satisfies V1Engineer;

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value));
const invalid = { version: 1, error: "snapshot-invalid" } satisfies V1Engineer;

test("Engineer validates a display snapshot and drops extra fields at every level", () => {
  const parsed = readEngineer(() =>
    bytes({
      ...snapshot,
      privateText: "synthetic ignored text",
      health: { ...snapshot.health, output: "synthetic ignored output" },
      components: {
        gateway: { ...snapshot.components.gateway, path: "/synthetic" },
      },
      rollout: {
        ...snapshot.rollout,
        targets: [
          { ...snapshot.rollout.targets[0], detail: "synthetic detail" },
        ],
      },
    }),
  );

  expect(parsed).toEqual(snapshot);

  const unknown = {
    ...snapshot,
    error: "snapshot-unavailable",
    health: { state: "unknown", at: null, ok: null, failing: [] },
  } satisfies V1Engineer;

  expect(readEngineer(() => bytes(unknown))).toEqual(unknown);

  const producerInvalid = {
    ...unknown,
    error: "snapshot-invalid",
  } satisfies V1Engineer;

  expect(readEngineer(() => bytes(producerInvalid))).toEqual(producerInvalid);
});

test("Engineer omits raw data on reader failures, bad values and unsupported versions", () => {
  expect(readEngineer(() => null)).toBeNull();
  expect(
    readEngineer(() => {
      throw new Error("synthetic reader exception");
    }),
  ).toEqual(invalid);

  for (const bad of [
    Uint8Array.of(0xff),
    encoder.encode("{"),
    bytes(null),
    bytes({ ...snapshot, version: 2 }),
    bytes({ ...snapshot, health: { ...snapshot.health, ok: "false" } }),
    bytes({ ...snapshot, fleet: "synthetic.invalid" }),
    bytes({
      ...snapshot,
      recent: Array.from({ length: 65 }, () => snapshot.recent[0]),
    }),
    bytes({
      ...snapshot,
      components: Object.fromEntries(
        Array.from({ length: 65 }, (_, i) => [
          `part-${i}`,
          snapshot.components.gateway,
        ]),
      ),
    }),
  ]) {
    expect(readEngineer(() => bad)).toEqual(invalid);
  }
});

test("Engineer rejects ambiguous dotted names without rejecting colon aliases", () => {
  for (const fleet of [
    "fixture.xn--bcher-kva",
    "fixture.Xn--Bcher-Kva",
    "fixture.xn--bcher-kva:8443",
    "shared:fixture.xn--bcher-kva",
    "fixture.lab1",
    "site:fixture.lab1",
  ]) {
    expect(readEngineer(() => bytes({ ...snapshot, fleet }))).toEqual(invalid);
  }

  for (const fleet of ["shared:irc", "site:docs", "xn--bcher-kva"]) {
    const display = { ...snapshot, fleet };

    expect(readEngineer(() => bytes(display))).toEqual(display);
  }
});

test("Engineer bounds compact UTF-8 bytes before decoding, not characters or projected size", () => {
  const withoutPadding = bytes({ ...snapshot, extra: "" }).byteLength;
  const room = 16 * 1024 - withoutPadding;
  const extra = "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
  const exact = bytes({ ...snapshot, extra });
  const oversized = bytes({ ...snapshot, extra: `${extra}x` });

  expect(exact.byteLength).toBe(16 * 1024);
  expect(oversized.byteLength).toBe(16 * 1024 + 1);
  expect(
    JSON.stringify({ ...snapshot, extra: `${extra}x` }).length,
  ).toBeLessThan(16 * 1024);
  expect(readEngineer(() => exact)).toEqual(snapshot);
  expect(readEngineer(() => oversized)).toEqual(invalid);
});

const overview = {
  apiVersion: 1,
  generatedAt: at * 1000,
  name: "Example",
  admiral: null,
  ships: [],
  longestIdle: null,
} satisfies Awaited<ReturnType<ApiV1Source["fleet"]>>;

const overviewWithSourceEngineer = { ...overview, engineer: { marker: true } };

async function fixture(
  engineerReader?: Parameters<typeof startApiV1Server>[0]["engineerReader"],
  fleet: ApiV1Source["fleet"] = async () => overview,
) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "stargate-engineer-"));
  const socketPath = join(dataDirectory, "officer.sock");

  const reserve = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null),
  });

  const listen = `127.0.0.1:${reserve.port}`;
  await reserve.stop(true);

  const view: ApiV1Source["officer"] = {
    fleet,
    ship: async () => undefined,
    crew: async () => undefined,
  };

  try {
    const server = await startApiV1Server({
      config: { listen, engineer: !!engineerReader },
      officers: [{ officer: "example", socketPath }],
      dataDirectory,
      source: { ...view, officer: view, gatewayFeatures: () => [] },
      diff: diffEvents,
      gateway: {
        startedAt: 0,
        version: "1.0.0",
        opencodeVersion: async () => null,
      },
      signal: AbortSignal.timeout(5000),
      timing: { streams: { pollMs: 20 } },
      ...(engineerReader && { engineerReader }),
    });

    const token = await apiToken(dataDirectory);

    return {
      request: (path: "fleet" | "events", method = "GET", authorised = true) =>
        fetch(new URL(`/api/v1/${path}`, server.url), {
          method,
          headers: authorised ? { Authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(2000),
        }),
      requestOfficer: (path: "fleet" | "events") =>
        fetch(`http://officer.invalid/api/v1/${path}`, {
          unix: socketPath,
          signal: AbortSignal.timeout(2000),
        }),
      async close() {
        await server.stop();
        await rm(dataDirectory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(dataDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function fleetEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const chunk = await reader.read();

    if (chunk.done) {
      throw new Error("Missing fleet event");
    }

    buffer += decoder.decode(chunk.value, { stream: true });
    const event = /^event: fleet\ndata: (.+)\n\n/m.exec(buffer)?.[1];

    if (event) {
      return JSON.parse(event);
    }
  }
}

test("Engineer uses the admitted fleet read and emits an existing fleet event when only Engineer changes", async () => {
  let current: Uint8Array | null = bytes(snapshot);
  const read = mock(() => current);

  const server = await fixture(read, async () => overviewWithSourceEngineer);

  try {
    expect((await server.request("fleet", "GET", false)).status).toBe(401);
    expect((await server.request("events", "GET", false)).status).toBe(401);
    expect((await server.request("fleet", "HEAD")).status).toBe(200);
    expect((await server.request("events", "HEAD")).status).toBe(200);
    expect(read).not.toHaveBeenCalled();

    const fleet = await server.request("fleet");
    expect(fleet.status).toBe(200);
    const enriched = (await fleet.json()) as V1Fleet;

    expect(enriched.engineer).toEqual(snapshot);

    const previous = { fleet: enriched, ships: {} };

    const repacked = {
      fleet: { ...enriched, engineer: { ...snapshot, at: at + 1 } },
      ships: {},
    };

    expect(diffEvents(previous, repacked, at * 1000)).toEqual([]);

    const stream = await server.request("events");
    const reader = stream.body?.getReader();

    if (!reader) {
      throw new Error("Missing stream");
    }

    const first = await fleetEvent(reader);

    expect(first).toMatchObject({
      engineer: snapshot,
      gateway: { features: [{ key: "api.engineer", enabled: true }] },
    });
    expect(first).not.toHaveProperty("engineer.marker");

    const changed = {
      ...snapshot,
      reports: { ...snapshot.reports, queued: 1 },
    };

    current = bytes(changed);
    expect(await fleetEvent(reader)).toMatchObject({ engineer: changed });
    current = null;
    expect(await fleetEvent(reader)).toMatchObject({ engineer: null });
    current = bytes({ version: 2, privateText: "synthetic ignored text" });
    const invalidFrame = await fleetEvent(reader);

    expect(invalidFrame).toMatchObject({ engineer: invalid });
    expect(invalidFrame).not.toHaveProperty("engineer.at");
    await reader.cancel();
  } finally {
    await server.close();
  }
});

test("a stale fleet overview can emit a fresh Engineer health observation", async () => {
  let unavailable = false;
  let current = bytes(snapshot);

  const server = await fixture(
    () => current,
    async () => {
      if (unavailable) {
        throw new Error("Synthetic overview unavailable");
      }

      return overview;
    },
  );

  try {
    const stream = await server.request("events");
    const reader = stream.body?.getReader();

    if (!reader) {
      throw new Error("Missing stream");
    }

    expect(await fleetEvent(reader)).toMatchObject({ engineer: snapshot });
    unavailable = true;

    const stale = { overviewStale: true, generatedAt: overview.generatedAt };

    expect(await fleetEvent(reader)).toMatchObject({
      ...stale,
      engineer: snapshot,
    });

    const updated = { ...snapshot, health: { ...snapshot.health, at: at + 1 } };

    current = bytes(updated);
    expect(await fleetEvent(reader)).toMatchObject({
      ...stale,
      engineer: updated,
    });
    await reader.cancel();
  } finally {
    await server.close();
  }
});

test("Engineer from the raw overview is omitted without injection and on officer sockets", async () => {
  const read = mock(() => bytes(snapshot));

  for (const [injection, officer] of [
    [undefined, false],
    [read, true],
  ] as const) {
    const server = await fixture(
      injection,
      async () => overviewWithSourceEngineer,
    );

    try {
      const request = officer ? server.requestOfficer : server.request;
      const fleet = await request("fleet");

      expect(fleet.status).toBe(200);
      const payload = await fleet.json();
      expect(payload).not.toHaveProperty("engineer");
      expect(payload).toHaveProperty("gateway.features", []);

      const stream = await request("events");
      expect(stream.status).toBe(200);
      const reader = stream.body?.getReader();

      if (!reader) {
        throw new Error("Missing stream");
      }

      expect(await fleetEvent(reader)).not.toHaveProperty("engineer");
      await reader.cancel();
    } finally {
      await server.close();
    }
  }

  expect(read).not.toHaveBeenCalled();
});

test("operator reads only a bounded regular status file and ages out a stopped publisher", async () => {
  const directory = await mkdtemp(join(tmpdir(), "engineer-file-"));
  const file = join(directory, "status.json");

  async function read(now?: number) {
    const bytes = await statusFile(directory).catch(() => new Uint8Array(0));

    return readEngineer(() => bytes, now);
  }

  const good = {
    ...snapshot,
    health: { state: "ok", ok: true, at, failing: [] },
  } satisfies V1Engineer;

  try {
    await chmod(directory, 0o2750);
    expect(await read()).toBeNull();
    await writeFile(file, bytes(good));
    await chmod(file, 0o640);
    expect(await read(at + 1800)).toEqual(good);
    expect(await read(at + 1801)).toMatchObject({
      health: { state: "stale", ok: null },
    });
    expect(await read(at - 1)).toEqual(invalid);
    await chmod(file, 0o644);
    expect(await read()).toEqual(invalid);
    await chmod(file, 0o640);
    await writeFile(file, new Uint8Array(16_385));
    expect(await read()).toEqual(invalid);
    await rm(file);
    await symlink("status.json", file);
    expect(await read()).toEqual(invalid);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("operator sampling coalesces reads and stops with the listener", async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<Uint8Array>();
  const load = mock(() => pending.promise);
  const read = installedEngineer(controller.signal, load);

  try {
    expect(read()).toBeNull();
    expect(read()).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
    pending.resolve(bytes(snapshot));
    await pending.promise;
    expect(readEngineer(read)).toEqual(snapshot);
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    controller.abort();
  }

  installedEngineer(controller.signal, load);
  expect(load).toHaveBeenCalledTimes(1);
});

test("inconsistent health cannot keep a positive verdict", () => {
  for (const state of ["stale", "failing", "unknown"]) {
    expect(
      readEngineer(() =>
        bytes({ ...snapshot, health: { state, at, ok: true, failing: [] } }),
      ),
    ).toEqual(invalid);
  }
});
