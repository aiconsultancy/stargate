import { expect, spyOn, test as bunTest } from "bun:test";
import * as fs from "node:fs/promises";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import pino from "pino";
import { runCli } from "../src/app/cli";
import { quotaWorkers } from "../src/app/usage-guard";
import {
  collectUsageSnapshot,
  readQuotaSnapshotFile,
  usageCollectorConfigSchema,
} from "../src/backends/quota/collector-snapshot";
import {
  type QuotaBalanceSnapshot,
  QuotaReader,
  readUsageGuard,
} from "../src/backends/quota/quota";
import { UsageGuard } from "../src/backends/quota/usage-guard";
import {
  quotaReading,
  usageGuardSchema,
} from "../src/backends/quota/quota-watch";
import { configSchema } from "../src/config";

const signal = new AbortController().signal;
const owner = process.getuid?.() ?? 0;

const proxy = {
  baseURL: "http://127.0.0.1:8317",
  managementKeyFile: "/etc/example/proxy-management.key",
};

const snapshotFile = "/run/example-usage/balances.json";
const stateFile = "/var/lib/example-gateway/policy.json";
const decodeGuard = Schema.decodeUnknownSync(usageGuardSchema);
const decodeCollector = Schema.decodeUnknownSync(usageCollectorConfigSchema);
const test = bunTest.skipIf(process.platform !== "linux");

async function fixtureDirectory() {
  return mkdtemp(join(await realpath(homedir()), "usage-snapshot-"));
}

function mockProxy(handle: (request: Request) => Response | Promise<Response>) {
  const fetch = async (...[input, init]: Parameters<typeof globalThis.fetch>) =>
    handle(new Request(input, init));

  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fetch, { preconnect: () => {} }),
  );
}

function balance(
  provider: "claude" | "codex",
  remainingPercent: number,
  observedAt: number,
): QuotaBalanceSnapshot["accounts"][number] {
  return {
    provider,
    status: "ok",
    observedAt,
    windows: [
      { scope: "subscription", active: true, remainingPercent, resetAt: null },
    ],
  };
}

bunTest(
  "snapshot and collector settings are opt-in and validate their sources",
  () => {
    expect(decodeGuard({}).enabled).toBe(false);
    expect(decodeCollector({}).usageCollector).toBeUndefined();
    expect(
      decodeCollector({ usageCollector: {} }).usageCollector?.enabled,
    ).toBe(false);

    const guard = {
      enabled: true,
      sender: "example-admiral",
      stateFile,
      snapshotFile,
      snapshotOwnerUid: owner,
    };

    expect(decodeGuard(guard).snapshotFile).toBe(snapshotFile);
    expect(
      decodeGuard({ ...guard, snapshotMaxAgeMs: 180_000 }).snapshotMaxAgeMs,
    ).toBe(180_000);

    for (const invalid of [
      { snapshotOwnerUid: undefined },
      { snapshotOwnerUid: -1 },
      { snapshotOwnerUid: 1.5 },
      { snapshotOwnerUid: "1000" },
      { snapshotMaxAgeMs: 0 },
      { snapshotMaxAgeMs: 3_600_001 },
      { snapshotFile: "balances.json" },
      { snapshotFile: "/run/../run/balances.json" },
      { snapshotFile: undefined, proxy },
      { proxy },
      { stateFile: snapshotFile },
    ]) {
      expect(() => decodeGuard({ ...guard, ...invalid })).toThrow();
    }

    const collector = {
      enabled: true,
      proxy,
      snapshotFile,
      providers: ["claude"] as const,
    };

    expect(
      decodeCollector({ usageCollector: collector }).usageCollector,
    ).toEqual(collector);

    expect(() =>
      Schema.decodeUnknownSync(configSchema)({ usageCollector: collector }),
    ).toThrow(/Unrecognized key.*usageCollector/);
    expect(() =>
      decodeCollector({ usageCollector: collector, bots: [] }),
    ).toThrow();

    for (const invalid of [
      { proxy: undefined },
      { snapshotFile: undefined },
      { snapshotFile: proxy.managementKeyFile },
      { providers: undefined },
      { providers: [] },
      { providers: ["claude", "claude"] },
      { providers: ["example-provider"] },
      { pluginProviders: ["example-provider", "example-provider"] },
      { proxy: { ...proxy, baseURL: "https://example.com" } },
      { proxy: { ...proxy, key: "fixture-only" } },
    ]) {
      expect(() =>
        decodeCollector({ usageCollector: { ...collector, ...invalid } }),
      ).toThrow();
    }
  },
);

bunTest.each(["claude", "codex"])(
  "collector rejects the reserved plugin ID %s",
  (id) => {
    expect(() =>
      decodeCollector({
        usageCollector: {
          enabled: true,
          proxy,
          snapshotFile,
          providers: [],
          pluginProviders: [id],
        },
      }),
    ).toThrow(/reserved IDs codex and claude/);
  },
);

bunTest.skipIf(process.platform === "linux")(
  "gateway startup and collection reject snapshot mode on non-Linux hosts",
  async () => {
    const usageGuard = decodeGuard({
      enabled: true,
      sender: "example-admiral",
      stateFile,
      snapshotFile,
      snapshotOwnerUid: owner,
    });

    const message =
      "Quota snapshot mode requires Linux with /proc/self/fd available";

    expect(() =>
      quotaWorkers({ usageGuard }, pino({ enabled: false }), () => {}),
    ).toThrow(message);
    await expect(
      readQuotaSnapshotFile(snapshotFile, owner, signal),
    ).rejects.toThrow(message);
    await expect(
      collectUsageSnapshot(
        {
          enabled: true,
          proxy,
          snapshotFile,
          providers: ["claude"],
        },
        signal,
      ),
    ).rejects.toThrow(message);
  },
);

test("snapshot rejects wrong ownership, writable files and directories, and links", async () => {
  const directory = await fixtureDirectory();
  const path = join(directory, "balances.json");
  const fileLink = join(directory, "link.json");
  const hardLink = join(directory, "hard-link.json");
  const dirLink = join(directory, "alias");
  const read = () => readQuotaSnapshotFile(path, owner, signal);

  try {
    await writeFile(path, '{"accounts":[]}', { mode: 0o640 });
    expect(await read()).toEqual({ accounts: [] });
    await expect(
      readQuotaSnapshotFile(path, owner + 1, signal),
    ).rejects.toThrow();

    await symlink(path, fileLink);
    await symlink(directory, dirLink);
    await expect(
      readQuotaSnapshotFile(fileLink, owner, signal),
    ).rejects.toThrow();
    await expect(
      readQuotaSnapshotFile(join(dirLink, "balances.json"), owner, signal),
    ).rejects.toThrow();

    await link(path, hardLink);
    await expect(read()).rejects.toThrow("Invalid quota snapshot file");
    await expect(
      readQuotaSnapshotFile(hardLink, owner, signal),
    ).rejects.toThrow("Invalid quota snapshot file");
    await rm(hardLink);

    for (const mode of [0o664, 0o646]) {
      await chmod(path, mode);
      await expect(read()).rejects.toThrow("Invalid quota snapshot file");
    }

    await chmod(path, 0o644);
    await chmod(directory, 0o770);
    await expect(read()).rejects.toThrow("Untrusted quota snapshot directory");

    const nested = join(directory, "nested");
    const nestedPath = join(nested, "balances.json");
    await mkdir(nested);
    await writeFile(nestedPath, '{"accounts":[]}');
    await chmod(directory, 0o1777);

    await expect(
      readQuotaSnapshotFile(nestedPath, owner, signal),
    ).rejects.toThrow("Untrusted quota snapshot directory");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("snapshot reads are bounded and strictly validate observation fields", async () => {
  const directory = await fixtureDirectory();
  const path = join(directory, "balances.json");
  const account = balance("claude", 50, Date.now());

  const invalid = [
    "",
    "{",
    JSON.stringify({ accounts: [], raw: "fixture-only" }),
    JSON.stringify({
      accounts: [{ ...account, account: "fixture-account" }],
    }),
    JSON.stringify({ accounts: [balance("claude", 101, Date.now())] }),
    JSON.stringify({ accounts: Array.from({ length: 11 }, () => account) }),
    JSON.stringify({
      accounts: [
        {
          ...account,
          windows: Array.from({ length: 17 }, () => account.windows[0]),
        },
      ],
    }),
    '{"accounts":[]}' + " ".repeat(128 * 1024),
  ];

  try {
    await expect(readQuotaSnapshotFile(path, owner, signal)).rejects.toThrow();

    for (const contents of invalid) {
      await writeFile(path, contents, { mode: 0o644 });
      await expect(
        readQuotaSnapshotFile(path, owner, signal),
      ).rejects.toThrow();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("usage collect publishes sanitized balances atomically and replaces unavailable upstream observations", async () => {
  const directory = await fixtureDirectory();
  const path = join(directory, "balances.json");
  const key = join(directory, "management.key");
  const configPath = join(directory, "collector.json");
  const args = ["usage", "collect", "--config", configPath];
  const output = spyOn(console, "log").mockImplementation(() => {});
  const marker = "fixture-secret";
  let upstreamUnavailable = false;
  let requests = 0;

  const fetch = mockProxy((request) => {
    requests++;

    if (request.headers.get("authorization") !== `Bearer ${marker}`) {
      return new Response(null, { status: 401 });
    }

    switch (new URL(request.url).pathname) {
      case "/v8/management/credentials":
        return Response.json({
          files: [
            {
              provider: "claude",
              auth_index: marker,
              email: "worker@example.com",
            },
            { provider: "example-provider", auth_index: marker },
            { provider: marker, auth_index: marker },
          ],
        });
      case "/v8/management/requests/api-call":
        return Response.json({
          status_code: upstreamUnavailable ? 503 : 200,
          body: JSON.stringify({
            seven_day: { utilization: 95 },
            access_token: marker,
          }),
        });
      case "/v0/management/quota/providers":
        return Response.json({
          providers: [
            { provider: "example-provider", display_name: marker },
            { provider: marker, display_name: "Unconfigured provider" },
          ],
        });
      case "/v0/management/quota/fetch":
        return Response.json({
          subscription: { plan: marker },
          groups: [{ buckets: [{ window: marker, remainingFraction: 0.3 }] }],
        });
      default:
        return new Response(null, { status: 404 });
    }
  });

  const config = {
    enabled: true,
    proxy: { ...proxy, managementKeyFile: key },
    snapshotFile: path,
    providers: ["claude", "codex"] as const,
    pluginProviders: ["example-provider"],
  };

  try {
    await writeFile(key, marker, { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({ usageCollector: {} }));
    await runCli(["usage", "--help", "--config", "/missing/config"]);
    expect(output.mock.calls.flat().join(" ")).toContain(
      "stargate usage collect",
    );
    await expect(runCli(args)).rejects.toThrow("enabled usageCollector");
    expect(requests).toBe(0);

    await writeFile(configPath, JSON.stringify({ usageCollector: config }));
    expect(await runCli(args)).toEqual({ command: "exit" });
    expect(requests).toBe(4);
    expect((await stat(path)).mode & 0o777).toBe(0o644);
    const first = await readFile(path, "utf8");
    expect(first).not.toMatch(
      /fixture-secret|worker@example|usedPercent|access_token|identity|claude-1|display_name|management.key/,
    );
    expect(await readQuotaSnapshotFile(path, owner, signal)).toMatchObject({
      accounts: [
        {
          provider: "claude",
          status: "ok",
          windows: [{ remainingPercent: 5 }],
        },
        { provider: "codex", status: "unavailable", windows: [] },
      ],
      pluginAccounts: [
        {
          provider: "example-provider",
          status: "ok",
          windows: [{ remainingPercent: 30, resetAt: null }],
        },
      ],
    });

    const previous = await open(path, "r");

    try {
      upstreamUnavailable = true;
      await runCli(args);
      expect(await previous.readFile("utf8")).toBe(first);
      expect(await readQuotaSnapshotFile(path, owner, signal)).toMatchObject({
        accounts: [
          { provider: "claude", status: "unavailable", windows: [] },
          { provider: "codex", status: "unavailable", windows: [] },
        ],
      });
    } finally {
      await previous.close();
    }

    const link = join(directory, "link.json");
    await symlink(key, link);
    await expect(
      collectUsageSnapshot({ ...config, snapshotFile: link }, signal),
    ).rejects.toThrow("Quota snapshot requires a separate file");
    expect(await readFile(key, "utf8")).toBe(marker);
    expect((await readdir(directory)).toSorted()).toEqual([
      "balances.json",
      "collector.json",
      "link.json",
      "management.key",
    ]);
  } finally {
    output.mockRestore();
    fetch.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Claude-only collection preserves all ten selected accounts", async () => {
  const directory = await fixtureDirectory();
  const path = join(directory, "balances.json");
  const key = join(directory, "management.key");

  const emails = Array.from(
    { length: 10 },
    (_, index) => `user${index}@example.com`,
  );

  const requests: string[] = [];

  const fetch = mockProxy(async (request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);

    switch (path) {
      case "/v8/management/credentials":
        return Response.json({
          files: emails.map((email, index) => ({
            provider: "claude",
            email,
            auth_index: `index-${index}`,
          })),
        });
      case "/v8/management/requests/api-call":
        expect(await request.text()).toContain("api.anthropic.com");

        return Response.json({
          status_code: 200,
          body: { seven_day: { utilization: 95 } },
        });
      default:
        throw new Error("Unexpected proxy request");
    }
  });

  try {
    await writeFile(key, "fixture-key", { mode: 0o600 });
    await collectUsageSnapshot(
      {
        enabled: true,
        snapshotFile: path,
        providers: ["claude"],
        proxy: {
          ...proxy,
          managementKeyFile: key,
          accounts: { claude: emails },
        },
      },
      signal,
    );

    const snapshot = await readQuotaSnapshotFile(path, owner, signal);
    expect(snapshot.accounts).toHaveLength(10);

    for (const account of snapshot.accounts) {
      expect(account).toMatchObject({
        provider: "claude",
        status: "ok",
        windows: [{ remainingPercent: 5 }],
      });
    }

    expect(snapshot.pluginAccounts).toEqual([]);
    expect(requests).toEqual([
      "/v8/management/credentials",
      ...emails.map(() => "/v8/management/requests/api-call"),
    ]);
  } finally {
    fetch.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("usage collect rejects the configuration path and symlink aliases as its destination", async () => {
  const directory = await fixtureDirectory();
  const configPath = join(directory, "collector.json");
  const alias = join(directory, "alias.json");

  try {
    await symlink(configPath, alias);

    for (const [input, output] of [
      [configPath, configPath],
      [alias, configPath],
      [configPath, alias],
    ] as const) {
      const contents = JSON.stringify({
        usageCollector: {
          enabled: true,
          proxy: {
            ...proxy,
            managementKeyFile: join(directory, "management.key"),
          },
          snapshotFile: output,
          providers: ["claude"],
        },
      });

      await writeFile(configPath, contents, { mode: 0o600 });
      await expect(
        runCli(["usage", "collect", "--config", input]),
      ).rejects.toThrow("Quota snapshot requires a separate file");
      expect(await readFile(configPath, "utf8")).toBe(contents);
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["configuration", "management key"])(
  "usage collect rejects another path to the %s inode",
  async (source) => {
    const directory = await fixtureDirectory();
    const configPath = join(directory, "collector.json");
    const key = join(directory, "management.key");
    const path = join(directory, "balances.json");
    const protectedFile = source === "configuration" ? configPath : key;

    const config = {
      usageCollector: {
        enabled: true,
        proxy: { ...proxy, managementKeyFile: key },
        snapshotFile: path,
        providers: ["claude"],
      },
    };

    const fetch = mockProxy(async () => {
      await rename(protectedFile, path);

      return Response.json({ files: [] });
    });

    try {
      await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
      await writeFile(key, "fixture-key", { mode: 0o600 });
      const before = await readFile(protectedFile, "utf8");

      // Realpath keeps the names distinct. The inode check must reject the
      // Alias before the generic destination link-count check.
      await link(protectedFile, path);
      expect(await realpath(path)).not.toBe(await realpath(protectedFile));
      await expect(
        runCli(["usage", "collect", "--config", configPath]),
      ).rejects.toThrow("Quota snapshot requires a separate file");
      expect(await readFile(protectedFile, "utf8")).toBe(before);
      expect(await readFile(path, "utf8")).toBe(before);
      expect(fetch).not.toHaveBeenCalled();

      await rm(path);
      await expect(
        runCli(["usage", "collect", "--config", configPath]),
      ).rejects.toThrow("Quota snapshot requires a separate file");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect((await stat(path)).nlink).toBe(1);
      expect(await readFile(path, "utf8")).toBe(before);
    } finally {
      fetch.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("usage collect protects the configuration inode moved after the CLI reads it", async () => {
  const directory = await fixtureDirectory();
  const configPath = join(directory, "collector.json");
  const key = join(directory, "management.key");
  const path = join(directory, "balances.json");

  const contents = JSON.stringify({
    usageCollector: {
      enabled: true,
      proxy: { ...proxy, managementKeyFile: key },
      snapshotFile: path,
      providers: ["claude"],
    },
  });

  const real = fs.realpath;

  const lookup = spyOn(fs, "realpath").mockImplementation((async (
    target: Parameters<typeof fs.realpath>[0],
  ) => {
    if (target === key) {
      await rename(configPath, path);
    }

    return real(target);
  }) as typeof fs.realpath);

  const fetch = mockProxy(() => Response.json({ files: [] }));

  try {
    await writeFile(configPath, contents, { mode: 0o600 });
    await writeFile(key, "fixture-key", { mode: 0o600 });
    await expect(
      runCli(["usage", "collect", "--config", configPath]),
    ).rejects.toThrow("Quota snapshot requires a separate file");
    expect(await readFile(path, "utf8")).toBe(contents);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    lookup.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("collection protects the opened management key through rotation and publication", async () => {
  const directory = await fixtureDirectory();
  const key = join(directory, "management.key");
  const opened = join(directory, "opened.key");
  const path = join(directory, "balances.json");
  const real = fs.open;

  const keyOpen = spyOn(fs, "open").mockImplementation(async (...args) => {
    if (args[0] !== key) {
      return real(...args);
    }

    await rename(key, join(directory, "previous.key"));
    await writeFile(key, "fixture-rotated-key", { mode: 0o600 });
    const file = await real(...args);
    await rename(key, opened);

    return file;
  });

  const fetch = mockProxy(async (request) => {
    expect(request.headers.get("Authorization")).toBe(
      "Bearer fixture-rotated-key",
    );
    await rename(opened, path);

    return Response.json({ files: [] });
  });

  try {
    await writeFile(key, "fixture-key", { mode: 0o600 });
    await expect(
      collectUsageSnapshot(
        {
          enabled: true,
          proxy: { ...proxy, managementKeyFile: key },
          snapshotFile: path,
          providers: ["claude"],
        },
        signal,
      ),
    ).rejects.toThrow("Quota snapshot requires a separate file");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await readFile(path, "utf8")).toBe("fixture-rotated-key");
  } finally {
    fetch.mockRestore();
    keyOpen.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("collector and direct quota reads treat 21 plugin accounts as unavailable without polling", async () => {
  const directory = await fixtureDirectory();
  const path = join(directory, "balances.json");
  const key = join(directory, "management.key");
  const provider = "example-provider";
  const proxyConfig = { ...proxy, managementKeyFile: key };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const requests: string[] = [];

  const fetch = mockProxy((request) => {
    const route = new URL(request.url).pathname;
    requests.push(route);

    switch (route) {
      case "/v8/management/credentials":
        return Response.json({
          files: Array.from({ length: 21 }, (_, index) => ({
            provider,
            auth_index: `index-${index}`,
          })),
        });
      case "/v0/management/quota/providers":
        return Response.json({
          providers: [{ provider, display_name: "Example Provider" }],
        });
      default:
        return Response.json({
          groups: [{ buckets: [{ remainingFraction: 1 }] }],
        });
    }
  });

  try {
    await writeFile(key, "fixture-key", { mode: 0o600 });

    const reader = new QuotaReader(
      proxyConfig,
      Date.now,
      [],
      undefined,
      console,
    );

    const direct = await reader.read(signal);
    await collectUsageSnapshot(
      {
        enabled: true,
        snapshotFile: path,
        providers: [],
        pluginProviders: [provider],
        proxy: proxyConfig,
      },
      signal,
    );
    const published = await readQuotaSnapshotFile(path, owner, signal);

    for (const snapshot of [direct, published]) {
      expect(snapshot.pluginAccounts).toMatchObject([
        { provider, status: "unavailable", windows: [] },
      ]);
      expect(
        await quotaReading(snapshot, provider, undefined, Date.now()),
      ).toEqual({
        status: "unavailable",
      });
    }

    expect(requests).toEqual([
      "/v8/management/credentials",
      "/v0/management/quota/providers",
      "/v8/management/credentials",
      "/v0/management/quota/providers",
    ]);
    expect(warn.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        { provider, count: 21, limit: 20 },
        "Plugin quota account limit exceeded; provider balances unavailable",
      ]),
    );
  } finally {
    fetch.mockRestore();
    warn.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("collection keeps the verified parent if its path moves during polling", async () => {
  const directory = await fixtureDirectory();
  const parent = join(directory, "original");
  const moved = join(directory, "moved");
  const key = join(directory, "management.key");

  const fetch = mockProxy(async () => {
    await rename(parent, moved);
    await mkdir(parent);

    return Response.json({ files: [] });
  });

  try {
    await mkdir(parent);
    await writeFile(key, "fixture-key", { mode: 0o600 });
    await collectUsageSnapshot(
      {
        enabled: true,
        snapshotFile: join(parent, "balances.json"),
        providers: ["claude"],
        proxy: { ...proxy, managementKeyFile: key },
      },
      signal,
    );

    expect(await readdir(parent)).toEqual([]);
    expect(await readdir(moved)).toEqual(["balances.json"]);
  } finally {
    fetch.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["missing", "symlink", "read error"])(
  "a %s snapshot retains Claude's pause while native Codex can set its own pause",
  async (kind) => {
    const directory = await fixtureDirectory();
    const path = join(directory, "balances.json");
    const stateFile = join(directory, "policy.json");
    const nativeCodexFile = join(directory, "codex.json");
    let now = Date.parse("2026-01-01T12:00:00Z");
    let readError = false;

    const config = decodeGuard({
      enabled: true,
      sender: "example-admiral",
      snapshotFile: path,
      snapshotOwnerUid: owner,
      stateFile,
      nativeCodexFile,
    });

    const guard = new UsageGuard(
      { ...config, stateFile },
      {
        read: async (signal) => {
          if (readError) {
            throw new Error("Snapshot read failed");
          }

          return readQuotaSnapshotFile(path, owner, signal);
        },
      },
      [],
      async () => async () => {},
      { warn: () => {} },
      () => now,
    );

    try {
      await writeFile(
        path,
        JSON.stringify({ accounts: [balance("claude", 5, now)] }),
      );
      await guard.tick(signal);
      const before = await readUsageGuard(stateFile);
      expect(before).toMatchObject({ claude: { mode: "pause" } });
      expect(before["codex"]).toBeUndefined();

      now += 1000;
      await rm(path);
      readError = kind === "read error";

      if (kind === "symlink") {
        await symlink(stateFile, path);
      }

      await writeFile(
        nativeCodexFile,
        JSON.stringify({
          remainingPercent: 7,
          observedAt: now / 1000,
          resetAt: null,
        }),
        { mode: 0o600 },
      );

      const cancelled = new Error("Collection cancelled");
      await expect(guard.tick(AbortSignal.abort(cancelled))).rejects.toBe(
        cancelled,
      );
      expect(await readUsageGuard(stateFile)).toEqual(before);

      await guard.tick(signal);
      expect(await readUsageGuard(stateFile)).toMatchObject({
        claude: before["claude"],
        codex: { mode: "pause", remainingPercent: 7, observedAt: now },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("snapshot guard keeps the pinned state parent and replaces a swapped leaf", async () => {
  const directory = await fixtureDirectory();
  const path = join(directory, "balances.json");
  const parent = join(directory, "policy");
  const moved = join(directory, "moved");
  const stateFile = join(parent, "state.json");
  const movedState = join(moved, "state.json");
  const now = Date.parse("2026-01-01T12:00:00Z");
  const snapshot = { accounts: [balance("claude", 5, now)] };
  const contents = JSON.stringify(snapshot);

  const config = decodeGuard({
    enabled: true,
    sender: "example-admiral",
    snapshotFile: path,
    snapshotOwnerUid: owner,
    stateFile,
  });

  const guard = new UsageGuard(
    { ...config, stateFile },
    { read: (signal) => readQuotaSnapshotFile(path, owner, signal) },
    [{ account: "captain-a", channel: "#captain-a" }],
    async () => {
      await rename(parent, moved);
      await mkdir(parent);
      await rm(movedState);
      await symlink(path, movedState);

      return async () => {};
    },
    { warn: () => {} },
    () => now,
  );

  try {
    await writeFile(path, contents);
    await guard.tick(signal);

    expect(await readdir(parent)).toEqual([]);
    expect((await lstat(movedState)).isFile()).toBe(true);
    expect(await readUsageGuard(movedState)).toMatchObject({
      claude: { mode: "pause", attempted: ["captain-a"] },
    });
    expect(await readFile(path, "utf8")).toBe(contents);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("snapshot guard keeps per-provider policies across restart until fresh, verified balances arrive", async () => {
  const directory = await fixtureDirectory();
  const path = join(directory, "balances.json");
  const policy = join(directory, "policy.json");

  const config = decodeGuard({
    enabled: true,
    sender: "example-admiral",
    snapshotFile: path,
    snapshotOwnerUid: owner,
    snapshotMaxAgeMs: 5000,
    stateFile: policy,
  });

  const notices: string[] = [];
  let now = Date.parse("2026-01-01T12:00:00Z");

  const create = (stateFile = policy) =>
    new UsageGuard(
      { ...config, stateFile },
      { read: (signal) => readQuotaSnapshotFile(path, owner, signal) },
      [{ account: "captain-a", channel: "#captain-a" }],
      async (_target, message) => async () => {
        notices.push(message);
      },
      { warn: () => {} },
      () => now,
    );

  const publish = (...accounts: QuotaBalanceSnapshot["accounts"]) =>
    writeFile(path, JSON.stringify({ accounts }), { mode: 0o644 });

  try {
    await publish(balance("claude", 18, now), balance("codex", 10, now));
    await create().tick(signal);
    const initial = await readUsageGuard(policy);
    expect(initial).toMatchObject({
      claude: { mode: "warn" },
      codex: { mode: "pause" },
    });

    now += 1000;
    await publish(balance("claude", 8, now));
    await create().tick(signal);
    const paused = await readUsageGuard(policy);
    expect(paused).toMatchObject({
      claude: { mode: "pause" },
      codex: initial["codex"],
    });

    now += 5000;
    await publish(
      balance("claude", 60, now - 5000),
      balance("codex", 70, now + 1),
    );
    await create().tick(signal);
    expect(await readUsageGuard(policy)).toEqual(paused);
    expect(notices).toHaveLength(3);

    await rm(path);
    await create().tick(signal);
    expect(await readUsageGuard(policy)).toEqual(paused);

    await publish(balance("claude", 15, now), balance("codex", 70, now));
    const link = join(directory, "policy-alias");
    await symlink(path, link);
    await expect(create(link).tick(signal)).rejects.toThrow(
      "separate regular state file",
    );
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      accounts: [balance("claude", 15, now), balance("codex", 70, now)],
    });
    await create().tick(signal);
    await create().tick(signal);
    expect(await readUsageGuard(policy)).toMatchObject({
      claude: { mode: "warn", observedAt: now },
      codex: { mode: "normal", observedAt: now },
    });
    expect(notices).toHaveLength(5);
    expect(notices[3]).toContain("Claude 15% remaining");
    expect(notices[3]).toContain("available again");
    expect(notices[4]).toContain("Codex 70% remaining");
    expect(notices[4]).toContain("Resume saved crew work");

    now += 1000;
    await publish(balance("claude", 50, now), balance("codex", 70, now));
    await create().tick(signal);
    expect(await readUsageGuard(policy)).toMatchObject({
      claude: { mode: "normal", observedAt: now },
      codex: { mode: "normal", observedAt: now },
    });
    expect(notices).toHaveLength(6);
    expect(notices[5]).toContain("Claude 50% remaining");
    expect(notices[5]).toContain("Resume saved crew work");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
