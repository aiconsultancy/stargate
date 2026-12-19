import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { RuntimeStopped, start, startFailureMessage } from "../src/app/runtime";
import { manageService } from "../src/app/service";
import { maintenanceCli } from "../src/automation/maintenance/nightly/cli";
import {
  UnsupportedBunError,
  assertSupportedBun,
} from "../src/lib/installation-paths";
import { zodStringRecord } from "./fixtures/zod-string-record";

// An exact release: three numbers, no range.
const decodePin = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
);

test("Pi runtime packages stay pinned to one release", async () => {
  const { dependencies } = Schema.decodeUnknownSync(
    Schema.Struct({
      dependencies: zodStringRecord(Schema.String),
    }),
  )(await Bun.file(new URL("../package.json", import.meta.url)).json());

  const versions = [
    "@earendil-works/chord",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-durable",
  ].map((name) => decodePin(dependencies[name]));

  expect(new Set(versions).size).toBe(1);
});

test("Claude Agent SDK stays pinned to one exact release", async () => {
  const { dependencies } = Schema.decodeUnknownSync(
    Schema.Struct({
      dependencies: zodStringRecord(Schema.String),
    }),
  )(await Bun.file(new URL("../package.json", import.meta.url)).json());

  // The SDK bundles its Claude Code CLI; a range would change it silently.
  expect(dependencies["@anthropic-ai/claude-agent-sdk"]).toMatch(
    /^\d+\.\d+\.\d+$/,
  );
});

test("Codex SDK stays pinned to one exact release with its CLI", async () => {
  const { dependencies } = Schema.decodeUnknownSync(
    Schema.Struct({
      dependencies: zodStringRecord(Schema.String),
    }),
  )(await Bun.file(new URL("../package.json", import.meta.url)).json());

  const pinned = decodePin(dependencies["@openai/codex-sdk"]);

  // The SDK runs the CLI of its own version; the lock must agree.
  const sdk = Schema.decodeUnknownSync(
    Schema.Struct({
      version: Schema.String,
      dependencies: zodStringRecord(Schema.String),
    }),
  )(
    await Bun.file(
      new URL(
        "../node_modules/@openai/codex-sdk/package.json",
        import.meta.url,
      ),
    ).json(),
  );

  expect(sdk.version).toBe(pinned);
  expect(sdk.dependencies["@openai/codex"]).toBe(pinned);
});

test("dependency provenance checks every page, signature, count, and current head", async () => {
  const workflow = Schema.decodeUnknownSync(
    Schema.Struct({
      jobs: Schema.Struct({
        quality: Schema.Struct({
          steps: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              run: Schema.optional(Schema.String),
            }),
          ),
        }),
      }),
    }),
  )(
    Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/workflows/check.yml", import.meta.url),
      ).text(),
    ),
  );

  const script = workflow.jobs.quality.steps.find(
    ({ name }) => name === "Verify dependency commit provenance",
  )?.run;

  const filter = script?.split("jq -e")[1]?.match(/'([\s\S]+)'/)?.[1];

  if (!filter) {
    throw new Error("Missing dependency provenance filter");
  }

  const trusted = {
    sha: "head",
    author: { login: "dependabot[bot]" },
    commit: { verification: { verified: true } },
  };

  const first = { ...trusted, sha: "first" };

  const status = (pages: unknown[][], count: number, head = "head") =>
    spawnSync(
      "jq",
      [
        "-e",
        "--argjson",
        "count",
        String(count),
        "--arg",
        "head",
        head,
        filter,
      ],
      { input: JSON.stringify(pages), encoding: "utf8" },
    ).status;

  expect(status([[trusted]], 1)).toBe(0);
  expect(status([[first], [trusted]], 2)).toBe(0);
  expect(
    status([[first], [{ ...trusted, author: { login: "maintainer" } }]], 2),
  ).toBe(1);
  expect(
    status(
      [[{ ...trusted, commit: { verification: { verified: false } } }]],
      1,
    ),
  ).toBe(1);
  expect(status([[trusted]], 2)).toBe(1);
  expect(status([[trusted]], 1, "new-head")).toBe(1);
  expect(status([[]], 0)).toBe(1);
});

test("OpenCode SDK packages share an exact stable release and its Effect version", async () => {
  // Zod's `.default({})` filled a missing or undefined key.
  const decodeManifest = Schema.decodeUnknownSync(
    Schema.Struct({
      version: Schema.String,
      dependencies: zodStringRecord(Schema.String),
      peerDependencies: zodStringRecord(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed({})),
      ),
    }),
  );

  const read = async (path: string) =>
    decodeManifest(await Bun.file(new URL(path, import.meta.url)).json());

  const stargate = await read("../package.json");
  const plugin = await read("../node_modules/@opencode/plugin/package.json");
  const client = await read("../node_modules/@opencode/client/package.json");
  const schema = await read("../node_modules/@opencode/schema/package.json");

  const sdkVersion = decodePin(stargate.dependencies["@opencode/plugin"]);

  expect(stargate.dependencies["@opencode/client"]).toBe(sdkVersion);
  expect(stargate.dependencies["@opencode/schema"]).toBe(sdkVersion);
  expect(client.version).toBe(sdkVersion);
  expect(plugin.version).toBe(sdkVersion);
  expect(schema.version).toBe(sdkVersion);
  expect(plugin.dependencies["@opencode/client"]).toBe(sdkVersion);
  // One runtime copy: Stargate programs and the SDK share fiber/runtime types.
  expect(stargate.dependencies["effect"]).toMatch(/^\d+\.\d+\.\d+$/);
  expect(stargate.dependencies["effect"]).toBe(plugin.dependencies["effect"]);
  expect(stargate.dependencies["effect"]).toBe(
    client.peerDependencies["effect"],
  );
  expect(stargate.dependencies["effect"]).toBe(schema.dependencies["effect"]);
  expect(stargate.dependencies["@opencode/schema"]).toBe(
    plugin.dependencies["@opencode/schema"],
  );
  expect(stargate.dependencies["@opencode/schema"]).toBe(
    client.dependencies["@opencode/schema"],
  );
});

test("Dependabot updates OpenCode and Effect together after one day", async () => {
  const { updates } = Schema.decodeUnknownSync(
    Schema.Struct({
      updates: Schema.Array(
        Schema.Struct({
          "package-ecosystem": Schema.String,
          schedule: Schema.Struct({ interval: Schema.String }),
          cooldown: Schema.Struct({ "default-days": Schema.Finite }),
          // Zod's `.default([])` filled a missing or undefined key.
          ignore: Schema.Array(Schema.Unknown).pipe(
            Schema.withDecodingDefault(Effect.succeed([])),
          ),
          groups: zodStringRecord(
            Schema.Struct({ patterns: Schema.Array(Schema.String) }),
          ),
        }),
      ),
    }),
  )(
    Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/dependabot.yml", import.meta.url),
      ).text(),
    ),
  );

  const bun = updates.find((update) => update["package-ecosystem"] === "bun");
  expect(bun?.groups["opencode-sdk"]?.patterns).toEqual([
    "@opencode/*",
    "effect",
  ]);
  expect(bun?.ignore).toEqual([]);
  const groups = Object.keys(bun?.groups ?? {});
  expect(groups.indexOf("opencode-sdk")).toBeLessThan(
    groups.indexOf("dependencies"),
  );

  for (const update of updates) {
    expect(update.schedule.interval).toBe("daily");
    expect(update.cooldown["default-days"]).toBe(1);
  }
});

test("running Bun, mise pin, packageManager, and startup guard satisfy engines.bun", async () => {
  const manifest = Schema.decodeUnknownSync(
    Schema.Struct({
      engines: Schema.Struct({ bun: Schema.String }),
      packageManager: Schema.String,
    }),
  )(await Bun.file(new URL("../package.json", import.meta.url)).json());

  const mise = Schema.decodeUnknownSync(
    Schema.Struct({
      tools: Schema.Struct({ bun: Schema.String }),
    }),
  )(
    Bun.TOML.parse(
      await Bun.file(new URL("../mise.toml", import.meta.url)).text(),
    ),
  );

  const pinned = decodePin(mise.tools.bun);
  expect(manifest.packageManager).toBe(`bun@${pinned}`);
  expect(Bun.semver.satisfies(pinned, manifest.engines.bun)).toBe(true);
  // Runs during nightly release staging so hosts on an older Bun fail closed.
  expect(Bun.semver.satisfies(Bun.version, manifest.engines.bun)).toBe(true);
  expect(() => assertSupportedBun(pinned, manifest.engines.bun)).not.toThrow();
  expect(() => assertSupportedBun("1.4.4", ">=1.5.0")).toThrow(
    UnsupportedBunError,
  );
  expect(() => assertSupportedBun("1.4.4", ">=1.5.0")).toThrow(
    "Stargate requires Bun >=1.5.0 (running 1.4.4)",
  );

  // Verify every call site invokes the Bun version guard before side effects.
  const dir = await mkdtemp(join(tmpdir(), "stargate-bun-guard-"));
  const unitsDirectory = join(dir, "systemd-user");
  await mkdir(unitsDirectory, { recursive: true });

  try {
    const configPath = join(dir, "stargate.json");
    await writeFile(
      configPath,
      JSON.stringify({
        dataDirectory: join(dir, "data"),
        maintenance: {
          enabled: false,
          report: { bot: "helper", channel: "C123" },
          droid: {
            enabled: true,
            backend: {
              provider: {
                baseURL: "http://127.0.0.1:8317/v1",
                apiKeyEnv: "STARGATE_DROID_TEST_KEY",
              },
            },
          },
        },
        bots: [
          {
            id: "helper",
            slack: {
              appId: "A123",
              appTokenEnv: "SLACK_APP_TOKEN",
              botTokenEnv: "SLACK_BOT_TOKEN",
            },
            access: { users: ["U123"], channels: ["C123"] },
            backend: {
              type: "pi-durable",
              model: "openai/gpt-5",
              directory: dir,
            },
          },
        ],
      }),
    );

    const systemctlCalls: string[][] = [];

    const fakeRunner = {
      async run(command: readonly string[]) {
        systemctlCalls.push([...command]);

        return { code: 0, stdout: "", stderr: "" };
      },
    };

    await expect(
      start(join(dir, "missing.json"), "1.4.4"),
    ).rejects.toBeInstanceOf(UnsupportedBunError);
    await expect(
      manageService("install", join(dir, "missing.json"), "stargate", {
        bunVersion: "1.4.4",
        unitsDirectory,
        runSystemctl: async (...args) => {
          systemctlCalls.push(["systemctl", "--user", ...args]);

          return { stdout: "" };
        },
      }),
    ).rejects.toBeInstanceOf(UnsupportedBunError);
    await expect(
      maintenanceCli("install-timer", {
        configPath,
        bunVersion: "1.4.4",
        unitsDirectory,
        runner: fakeRunner,
      }),
    ).rejects.toBeInstanceOf(UnsupportedBunError);
    await expect(
      maintenanceCli("install-droid-timer", {
        configPath,
        bunVersion: "1.4.4",
        unitsDirectory,
        runner: fakeRunner,
      }),
    ).rejects.toBeInstanceOf(UnsupportedBunError);
    expect(await readdir(unitsDirectory)).toEqual([]);
    expect(systemctlCalls).toEqual([]);

    const unsupported = new UnsupportedBunError("1.4.4", ">=1.5.0");
    expect(startFailureMessage(unsupported)).toBe(unsupported.message);
    expect(
      startFailureMessage(new RuntimeStopped({ worker: "runtime" })),
    ).toContain("runtime failure");
    expect(startFailureMessage(new Error("raw-secret-token"))).not.toContain(
      "raw-secret-token",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
