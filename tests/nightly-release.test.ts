import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { bootstrapRelease } from "../scripts/bootstrap-stargate";
import { maintenanceSchema } from "../src/automation/maintenance/nightly/config";
import {
  type CommandOptions,
  type CommandRunner,
  processRunner,
} from "../src/automation/maintenance/nightly/exec";
import {
  readReady,
  waitReady,
  writeReady,
} from "../src/automation/maintenance/nightly/update/ready";
import {
  adoptRelease,
  githubHeaders,
  linkedRelease,
  namedRelease,
  newerRelease,
  pruneReleases,
  restoreCurrent,
  type StargateReleaseConfig,
  stageRelease,
  switchCurrent,
} from "../src/automation/maintenance/nightly/update/release";
import { readMetadata } from "../src/automation/maintenance/nightly/update/release-record";
import { tarball } from "./tar";

let directory: string;
let source: string;
let checkout: string;
let archive: Buffer;
let commit: string;

const state = {
  compare: "ahead",
  author: "github-actions[bot]",
  uploader: true,
  checksum: "",
  archive: undefined as Uint8Array<ArrayBuffer> | undefined,
  redirectList: false,
  storageAuthorization: [] as (string | null)[],
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();

const storage = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request): Response {
    state.storageAuthorization.push(request.headers.get("authorization"));

    if (new URL(request.url).pathname === "/list") {
      return Response.json(list());
    }

    return new Response(new Uint8Array(state.archive ?? archive));
  },
});

const redirectRepository = "fixture/redirected";
const repositoryPath = "/repos/aiconsultancy/stargate";
const repositoryIDPath = "/repositories/1459142785";
let apiPort = 0;

const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request): Response {
    const url = new URL(request.url);
    const redirectPath = `/repos/${redirectRepository}/`;

    if (url.pathname.startsWith(redirectPath)) {
      const suffix = url.pathname.slice(redirectPath.length);

      return new Response(null, {
        status: 301,
        headers: { location: `${repositoryIDPath}/${suffix}${url.search}` },
      });
    }

    const path = url.pathname.replace(repositoryIDPath, repositoryPath);
    const repo = repositoryPath;

    if (path === `${repo}/releases`)
    // An API redirect to another host must not carry the token (L1).
    {
      return state.redirectList
        ? Response.redirect(`http://127.0.0.1:${storage.port}/list`, 302)
        : Response.json(list());
    }

    if (path === `${repo}/releases/assets/1`)
    // Signed storage URL on another origin: credentials must not follow.
    {
      return Response.redirect(`http://127.0.0.1:${storage.port}/blob`, 302);
    }

    if (path === `${repo}/releases/assets/2`) {
      return new Response(state.checksum);
    }

    if (path === `${repo}/git/ref/tags/v0.2.0`) {
      return Response.json({ object: { type: "commit", sha: commit } });
    }

    if (path === `${repo}/compare/${commit}...main`) {
      return Response.json({ status: state.compare });
    }

    return new Response("missing", { status: 404 });
  },
});

apiPort = api.port ?? 0;

function list() {
  const base = `http://127.0.0.1:${apiPort}`;
  const repo = repositoryPath;
  const at = "2026-11-10T00:00:00Z";
  const uploader = state.uploader ? { uploader: { login: state.author } } : {};

  return [
    {
      id: 7,
      tag_name: "v0.2.0",
      draft: false,
      prerelease: false,
      published_at: at,
      author: { login: state.author, type: "Bot" },
      assets: [
        {
          id: 1,
          name: "stargate-v0.2.0.tar.gz",
          size: archive.length,
          url: `${base}${repo}/releases/assets/1`,
          created_at: at,
          updated_at: at,
          ...uploader,
        },
        {
          id: 2,
          name: "stargate-v0.2.0.tar.gz.sha256",
          size: 90,
          url: `${base}${repo}/releases/assets/2`,
          created_at: at,
          updated_at: at,
          ...uploader,
        },
      ],
    },
  ];
}

const bunCalls: string[][] = [];
const bunOptions: CommandOptions[] = [];
let testsPass = true;

const runner: CommandRunner = {
  async run(command, options) {
    if (
      command[0] === "bun" ||
      (command[0] === process.execPath && command[1] !== "--version")
    ) {
      bunCalls.push([...command]);
      bunOptions.push(options);

      return {
        code: command[1] === "test" && !testsPass ? 1 : 0,
        stdout: "",
        stderr: "",
      };
    }

    return processRunner.run(command, options);
  },
};

function config(root: string, withCheckout = true): StargateReleaseConfig {
  const release = Schema.decodeUnknownSync(maintenanceSchema)({
    stargate: { root },
  }).stargate;

  if (!release) {
    throw new Error("missing release configuration");
  }

  return {
    root,
    repository: release.repository,
    apiURL: `http://127.0.0.1:${apiPort}`,
    author: "github-actions[bot]",
    branch: "main",
    ...(withCheckout ? { checkout } : {}),
    requireTreeCheck: withCheckout,
    coolOffHours: 0,
    keep: 3,
    installCommand: release.installCommand,
    testCommand: release.testCommand,
  };
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "stargate-release-"));
  source = join(directory, "source");
  await mkdir(join(source, "src"), { recursive: true });
  git(directory, "init", "-q", "-b", "main", source);
  await writeFile(join(source, "package.json"), '{ "name": "stargate" }\n');
  await writeFile(join(source, "src", "main.ts"), "console.log(1);\n");
  await writeFile(join(source, "run.sh"), "#!/bin/sh\n");
  await chmod(join(source, "run.sh"), 0o755);
  await symlink("src/main.ts", join(source, "entry"));
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "feat: first");
  git(source, "tag", "v0.2.0");
  commit = git(source, "rev-parse", "HEAD");
  const path = join(directory, "stargate-v0.2.0.tar.gz");
  git(
    source,
    "archive",
    "--format=tar.gz",
    "--prefix=stargate-v0.2.0/",
    "-o",
    path,
    "v0.2.0",
  );
  archive = await readFile(path);
  checkout = join(directory, "checkout");
  execFileSync("git", ["clone", "-q", source, checkout]);
});

afterAll(async () => {
  void api.stop(true);
  void storage.stop(true);
  await rm(directory, { recursive: true, force: true });
});

beforeEach(() => {
  state.compare = "ahead";
  state.author = "github-actions[bot]";
  state.checksum = `${createHash("sha256").update(archive).digest("hex")}  stargate-v0.2.0.tar.gz\n`;
  state.storageAuthorization = [];
  state.uploader = true;
  state.archive = undefined;
  state.redirectList = false;
  testsPass = true;
  bunCalls.length = 0;
  bunOptions.length = 0;
});

async function newRoot(name: string) {
  const root = join(directory, name);
  await mkdir(join(root, "releases", "old"), { recursive: true });
  await writeFile(
    join(root, "releases", "old", "package.json"),
    '{ "name": "stargate" }\n',
  );
  await mkdir(join(root, "releases", "old", "src"));
  await writeFile(join(root, "releases", "old", "src", "main.ts"), "");
  await adoptRelease(root, join(root, "releases", "old"), "0.1.0");

  return root;
}

async function stage(root: string, withCheckout = true, repository?: string) {
  const settings = config(root, withCheckout);

  if (repository) {
    settings.repository = repository;
  }

  const headers = githubHeaders("secret-token");

  const release = await newerRelease(
    settings,
    headers,
    "0.1.0",
    Date.parse("2026-11-12T00:00:00Z"),
  );

  if (!release) {
    throw new Error("no release");
  }

  return stageRelease({
    config: settings,
    release,
    headers,
    runner,
    runID: crypto.randomUUID(),
    remaining: () => 3_600_000,
    signal: AbortSignal.timeout(30_000),
  });
}

describe("Stargate release update", () => {
  test("bootstrap installs the pinned new-format release without an old updater", async () => {
    const root = join(directory, "bootstrap");
    const settings = config(root, true);
    const headers = githubHeaders("secret-token");

    const release = await newerRelease(
      settings,
      headers,
      "0.1.0",
      Date.parse("2026-11-12T00:00:00Z"),
    );

    if (!release) {
      throw new Error("Fixture release missing");
    }

    const input = {
      config: settings,
      release,
      headers,
      commit,
      runner,
      runID: crypto.randomUUID(),
      remaining: () => 3_600_000,
      signal: AbortSignal.timeout(30_000),
    };

    await expect(
      bootstrapRelease({ ...input, commit: "0".repeat(40) }),
    ).rejects.toThrow("pinned commit");
    expect(await linkedRelease(root, "current")).toBeNull();
    const staged = await bootstrapRelease(input);
    expect(staged.metadata).toMatchObject({
      schema: "stargate.release.v1",
      commit,
      tree: "equal",
      verification: "verified",
    });
    expect((await linkedRelease(root, "current"))?.metadata).toEqual(
      staged.metadata,
    );
    await expect(
      bootstrapRelease({ ...input, runID: crypto.randomUUID() }),
    ).rejects.toThrow("without current");
  });

  test("adoption refuses an old-name package rather than registering an alias", async () => {
    const root = join(directory, "refuse-old");
    const path = join(root, "releases", "old");
    await mkdir(join(path, "src"), { recursive: true });
    await writeFile(join(path, "package.json"), '{"name":"pogo"}');
    await writeFile(join(path, "src", "main.ts"), "");
    await expect(adoptRelease(root, path, "0.1.0")).rejects.toThrow(
      "not an unpacked Stargate",
    );
    expect(await readMetadata(path)).toBeNull();
  });

  test("adopts a Stargate package with Stargate metadata alongside a release", async () => {
    const root = await newRoot("adopt-stargate");
    const path = join(root, "releases", "0.2.0");
    await mkdir(join(path, "src"), { recursive: true });
    await writeFile(join(path, "package.json"), '{ "name": "stargate" }');
    await writeFile(join(path, "src", "main.ts"), "");

    expect(await adoptRelease(root, path, "0.2.0")).toEqual({
      current: "unchanged",
    });
    expect(await readMetadata(path)).toMatchObject({
      schema: "stargate.release.v1",
      version: "0.2.0",
      verification: "adopted",
    });
    expect((await linkedRelease(root, "current"))?.metadata.version).toBe(
      "0.1.0",
    );
  });

  test("a repository URL stages a Stargate release through same-origin redirects", async () => {
    const root = await newRoot("redirected-stargate");
    const result = await stage(root, true, redirectRepository);
    expect(result.metadata).toMatchObject({
      schema: "stargate.release.v1",
      version: "0.2.0",
      verification: "verified",
      tree: "equal",
    });
    expect(await readMetadata(result.directory)).toEqual(result.metadata);
    expect(state.storageAuthorization).toEqual([null]);
    expect((await linkedRelease(root, "current"))?.name).toBe("old");
  });

  test("verifies, unpacks, compares with git archive, installs and tests", async () => {
    const root = await newRoot("ok");
    expect((await linkedRelease(root, "current"))?.metadata.version).toBe(
      "0.1.0",
    );
    const result = await stage(root);
    expect(result.metadata).toMatchObject({
      version: "0.2.0",
      tag: "v0.2.0",
      commit,
      verification: "verified",
      tree: "equal",
    });
    expect(bunCalls).toEqual([
      [process.execPath, "install", "--frozen-lockfile"],
      [process.execPath, "test"],
    ]);
    // The token reached the API only, never the storage redirect.
    expect(state.storageAuthorization).toEqual([null]);
    expect(await readlink(join(result.directory, "entry"))).toBe("src/main.ts");
    // Nothing live changed until the switch.
    expect((await linkedRelease(root, "current"))?.name).toBe("old");
    expect(await switchCurrent(root, "0.2.0")).toBe("old");
    expect(await readlink(join(root, "current"))).toBe("releases/0.2.0");
    expect(await readlink(join(root, "previous"))).toBe("releases/old");
    await restoreCurrent(root, "old");
    expect((await linkedRelease(root, "current"))?.name).toBe("old");
    // A verified release is reused instead of downloaded again.
    expect((await stage(root)).reused).toBe(true);
  });

  test("checksum, author, branch and tree failures fail closed", async () => {
    const cases: [string, () => void, string, boolean?][] = [
      [
        "checksum",
        () => {
          state.checksum = `${"0".repeat(64)}  stargate-v0.2.0.tar.gz\n`;
        },
        "checksum-mismatch",
      ],
      [
        "checksum-name",
        () => {
          state.checksum = state.checksum.replace("stargate-v0.2.0", "other");
        },
        "checksum-mismatch",
      ],
      [
        "author",
        () => {
          state.author = "someone";
        },
        "author-mismatch",
      ],
      [
        "branch",
        () => {
          state.compare = "diverged";
        },
        "tag-not-on-branch",
      ],
    ];

    for (const [name, change, reason] of cases) {
      const root = await newRoot(`bad-${name}`);
      change();
      await expect(stage(root)).rejects.toThrow(reason);
      expect(await readMetadata(join(root, "releases", "0.2.0"))).toBeNull();
      expect((await linkedRelease(root, "current"))?.name).toBe("old");
      expect(
        (await readdir(join(root, "releases"))).filter((n) =>
          n.startsWith(".staging"),
        ),
      ).toEqual([]);
      state.compare = "ahead";
      state.author = "github-actions[bot]";
      state.checksum = `${createHash("sha256").update(archive).digest("hex")}  stargate-v0.2.0.tar.gz\n`;
    }
  });

  test("a local tag with different content is a tree mismatch", async () => {
    const other = join(directory, "other-checkout");
    execFileSync("git", ["clone", "-q", source, other]);
    await writeFile(join(other, "extra.txt"), "changed\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "fix: other");
    git(other, "tag", "-f", "v0.2.0");
    const root = await newRoot("tree");
    const headers = githubHeaders(undefined);
    const base = { ...config(root), checkout: other };
    const release = await newerRelease(base, headers, "0.1.0", Date.now());

    if (!release) {
      throw new Error("no release");
    }

    await expect(
      stageRelease({
        config: base,
        release,
        headers,
        runner,
        runID: "x",
        remaining: () => 3_600_000,
        signal: AbortSignal.timeout(30_000),
      }),
    ).rejects.toThrow("tree-mismatch");
  });

  test("failing packaged tests set the release aside; current is unchanged", async () => {
    const root = await newRoot("tests");
    testsPass = false;
    await expect(stage(root, false)).rejects.toThrow("tests-failed");
    const names = await readdir(join(root, "releases"));
    expect(names.some((n) => n.startsWith(".failed-0.2.0-"))).toBe(true);
    expect(names).not.toContain("0.2.0");
    expect((await linkedRelease(root, "current"))?.name).toBe("old");
    expect(await pruneReleases(root, 3)).toEqual(
      names.filter((n) => n.startsWith(".failed-")),
    );
  });

  test("prune keeps current, previous and the newest releases", async () => {
    const root = await newRoot("prune");

    for (const version of ["0.3.0", "0.4.0", "0.5.0", "0.6.0"]) {
      const path = join(root, "releases", version);
      await mkdir(join(path, "src"), { recursive: true });
      await writeFile(join(path, "package.json"), '{ "name": "stargate" }\n');
      await writeFile(join(path, "src", "main.ts"), "");
      await adoptRelease(root, path, version);
    }

    await mkdir(join(root, "releases", "unmanaged"));
    await switchCurrent(root, "0.6.0");
    await switchCurrent(root, "0.3.0");
    // Current 0.3.0, previous 0.6.0, then the newest other: 0.5.0.
    expect((await pruneReleases(root, 3)).sort()).toEqual(["0.4.0", "old"]);
    expect((await readdir(join(root, "releases"))).sort()).toEqual([
      "0.3.0",
      "0.5.0",
      "0.6.0",
      "unmanaged",
    ]);
  });

  test("a root symlink in the archive is rejected before extraction", async () => {
    const root = await newRoot("symlink");
    const outside = join(directory, "outside");
    await mkdir(outside);
    state.archive = tarball([
      // Listed as "stargate-v0.2.0/", so a name-only listing check accepts it.
      { path: "stargate-v0.2.0/", type: "2", link: outside },
      { path: "stargate-v0.2.0/package.json", data: "{}" },
    ]);
    state.checksum = `${createHash("sha256").update(state.archive).digest("hex")}  stargate-v0.2.0.tar.gz\n`;
    await expect(stage(root, false)).rejects.toThrow("archive-invalid");
    expect(await readdir(outside)).toEqual([]);
    expect(bunCalls).toEqual([]);
  });

  test("a chain of contained-looking links that escapes is rejected after tar", async () => {
    const root = await newRoot("chain");
    state.archive = tarball([
      { path: "stargate-v0.2.0/", type: "5", mode: 0o755 },
      { path: "stargate-v0.2.0/package.json", data: "{}" },
      { path: "stargate-v0.2.0/deep/", type: "5", mode: 0o755 },
      { path: "stargate-v0.2.0/deep/back", type: "2", link: ".." },
      {
        path: "stargate-v0.2.0/escape",
        type: "2",
        // Lexically stargate-v0.2.0/outside; really <staging>/outside.
        link: "deep/back/../../outside",
      },
    ]);
    state.checksum = `${createHash("sha256").update(state.archive).digest("hex")}  stargate-v0.2.0.tar.gz\n`;
    await expect(stage(root, false)).rejects.toThrow("archive-invalid");
    expect(bunCalls).toEqual([]);
  });

  test("missing uploader or tree check fails closed", async () => {
    const root = await newRoot("uploader");
    state.uploader = false;
    await expect(stage(root)).rejects.toThrow("author-mismatch");
    state.uploader = true;
    const headers = githubHeaders(undefined);

    const release = await newerRelease(
      config(root),
      headers,
      "0.1.0",
      Date.now(),
    );

    if (!release) {
      throw new Error("no release");
    }

    await expect(
      stageRelease({
        config: { ...config(root, false), requireTreeCheck: true },
        release,
        headers,
        runner,
        runID: "tree",
        remaining: () => 3_600_000,
        signal: AbortSignal.timeout(30_000),
      }),
    ).rejects.toThrow("not-configured");
  });

  test("release install and tests run with a minimal private environment", async () => {
    process.env["STARGATE_TEST_SECRET"] = "never-inherited";

    try {
      const root = await newRoot("env");
      await stage(root);
      expect(bunOptions).toHaveLength(2);

      for (const options of bunOptions) {
        expect(options.inheritEnv).toBe(false);
        expect(Object.keys(options.env ?? {}).sort()).toEqual([
          "HOME",
          "LANG",
          "PATH",
          "TMPDIR",
          "XDG_CACHE_HOME",
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
          "XDG_STATE_HOME",
        ]);
        expect(options.env?.["HOME"]).toContain(
          join(root, "releases", ".staging-"),
        );
        expect(options.env?.["TMPDIR"]).toContain(
          join(root, "releases", ".staging-"),
        );
        expect(JSON.stringify(options.env)).not.toContain("never-inherited");
      }

      // The real runner gives such a child nothing else from this process.
      const child = await processRunner.run(["/usr/bin/env"], {
        timeoutMs: 5000,
        env: { PATH: "/usr/bin:/bin" },
        inheritEnv: false,
      });

      expect(child.stdout.trim()).toBe("PATH=/usr/bin:/bin");
    } finally {
      delete process.env["STARGATE_TEST_SECRET"];
    }
  });

  test("API redirects to another host drop the token", async () => {
    const root = await newRoot("redirect");
    state.redirectList = true;

    const release = await newerRelease(
      config(root),
      githubHeaders("secret-token"),
      "0.1.0",
      Date.now(),
    );

    expect(release?.version).toBe("0.2.0");
    expect(state.storageAuthorization).toEqual([null]);
  });

  test("adopt validates the directory and never replaces current", async () => {
    const root = await newRoot("adopt");
    await expect(
      adoptRelease(root, join(directory, "source"), "1.0.0"),
    ).rejects.toThrow("directly under");
    await expect(
      adoptRelease(root, join(root, "releases", "old"), "0.1.0"),
    ).rejects.toThrow("already managed");
    expect((await lstat(join(root, "current"))).isSymbolicLink()).toBe(true);
  });

  test("a hand-made release directory is never switched to and has no ready version", async () => {
    const root = await newRoot("hand-made");
    // Unpacked by hand: the files are there, the release metadata is not.
    const made = join(root, "releases", "0.9.0");
    await mkdir(join(made, "src"), { recursive: true });
    await writeFile(join(made, "package.json"), '{ "name": "stargate" }\n');
    await writeFile(join(made, "src", "main.ts"), "");
    await expect(switchCurrent(root, "0.9.0")).rejects.toThrow();
    expect(await readlink(join(root, "current"))).toBe("releases/old");
    // Invalid metadata is the same as none.
    await writeFile(
      join(made, ".stargate-release.json"),
      '{"version":"0.9.0"}',
    );
    await expect(switchCurrent(root, "0.9.0")).rejects.toThrow();
    const data = join(root, "data");
    await mkdir(data);
    expect(await writeReady(data, 1, made)).toBeNull();
    expect((await readReady(data))?.version).toBeNull();
    // Adopt is the supported way to mark an existing directory.
    await rm(join(made, ".stargate-release.json"));
    await adoptRelease(root, made, "0.9.0");
    expect(await switchCurrent(root, "0.9.0")).toBe("old");
    expect(await writeReady(data, 2, made)).toBe("0.9.0");
    expect((await readReady(data))?.version).toBe("0.9.0");
    await writeReady(
      data,
      3,
      made,
      [],
      [{ kind: "slack", id: "captain", state: "reconnecting" }],
    );
    expect(
      await waitReady(
        data,
        3,
        "0.9.0",
        0,
        async () => {},
        () => 4,
      ),
    ).toBe(false);
    await writeReady(
      data,
      3,
      made,
      [],
      [{ kind: "slack", id: "captain", state: "connected" }],
    );
    expect(
      await waitReady(
        data,
        3,
        "0.9.0",
        0,
        async () => {},
        () => 4,
      ),
    ).toBe(true);
  });

  test("a named release is looked up by its tag and must be published", async () => {
    const releases: Record<string, object> = {
      "v0.2.0": { tag_name: "v0.2.0", draft: false, prerelease: false },
      "v0.3.0": { tag_name: "v0.3.0", draft: true, prerelease: false },
      "v0.4.0": { tag_name: "v0.4.0", draft: false, prerelease: true },
      // The API answers with another release than the one asked for.
      "v0.5.0": { tag_name: "v0.6.0", draft: false, prerelease: false },
    };

    const seen: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const path = new URL(request.url).pathname;
        seen.push(path);

        const found =
          releases[
            path.replace("/repos/aiconsultancy/stargate/releases/tags/", "")
          ];

        return found
          ? Response.json({
              id: 1,
              published_at: null,
              author: null,
              assets: [],
              ...found,
            })
          : new Response(null, { status: 404 });
      },
    });

    try {
      const settings = {
        ...config(await newRoot("named")),
        apiURL: server.url.origin,
      };

      expect((await namedRelease(settings, {}, "0.2.0")).version).toBe("0.2.0");
      expect(seen).toEqual([
        "/repos/aiconsultancy/stargate/releases/tags/v0.2.0",
      ]);

      for (const version of ["0.3.0", "0.4.0", "0.5.0", "0.9.0", "v0.2.0"]) {
        await expect(namedRelease(settings, {}, version)).rejects.toMatchObject(
          { reason: "not-found" },
        );
      }
    } finally {
      await server.stop(true);
    }
  });

  test("staging rejects a candidate requiring a newer Bun on both fresh and reused releases", async () => {
    const bunTar = tarball([
      {
        path: "stargate-v0.2.0/",
        type: "5",
        mode: 0o755,
      },
      {
        path: "stargate-v0.2.0/package.json",
        data: JSON.stringify({
          name: "stargate",
          engines: { bun: ">=1.5.0" },
        }),
      },
      {
        path: "stargate-v0.2.0/src/",
        type: "5",
        mode: 0o755,
      },
      {
        path: "stargate-v0.2.0/src/main.ts",
        data: "console.log(1);\n",
      },
    ]);

    state.archive = bunTar;
    state.checksum = `${createHash("sha256").update(bunTar).digest("hex")}  stargate-v0.2.0.tar.gz\n`;

    const freshRoot = await newRoot("bun-fresh");

    const freshSettings = {
      ...config(freshRoot, false),
      // Smoke command that never runs tests/dependencies.test.ts.
      testCommand: ["bun", "-e", ""],
    };

    const headers = githubHeaders("secret-token");

    const release = await newerRelease(
      freshSettings,
      headers,
      "0.1.0",
      Date.parse("2026-11-12T00:00:00Z"),
    );

    if (!release) {
      throw new Error("no release");
    }

    await expect(
      stageRelease({
        config: freshSettings,
        release,
        headers,
        runner,
        runID: "bun-fresh-old",
        remaining: () => 300_000,
        signal: AbortSignal.timeout(10_000),
        bunVersion: "1.4.4",
      }),
    ).rejects.toMatchObject({ reason: "migration-required" });
    expect(bunCalls).toEqual([]);
    expect(
      await lstat(join(freshRoot, "releases", "0.2.0")).catch(() => null),
    ).toBeNull();

    // Stage cleanly under Bun 1.5.0, then verify reuse still refuses Bun 1.4.4.
    const staged = await stageRelease({
      config: freshSettings,
      release,
      headers,
      runner,
      runID: "bun-fresh-new",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      bunVersion: "1.5.0",
    });

    expect(staged.reused).toBe(false);
    bunCalls.length = 0;

    await expect(
      stageRelease({
        config: freshSettings,
        release,
        headers,
        runner,
        runID: "bun-reused-old",
        remaining: () => 300_000,
        signal: AbortSignal.timeout(10_000),
        bunVersion: "1.4.4",
      }),
    ).rejects.toMatchObject({ reason: "migration-required" });

    const servicePropsJson = (
      paths: readonly string[],
      overrides: Record<
        string,
        { type: string; data: unknown } | undefined
      > = {},
    ) => {
      const props: Record<string, { type: string; data: unknown }> = {
        ExecStart: {
          type: "a(sasbttttuii)",
          data: paths.map((executable) => [
            executable,
            [executable, "/srv/stargate/current/src/main.ts", "start"],
            false,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
          ]),
        },
        RootDirectory: { type: "s", data: "" },
        RootImage: { type: "s", data: "" },
        BindPaths: { type: "a(ssbt)", data: [] },
        BindReadOnlyPaths: { type: "a(ssbt)", data: [] },
        TemporaryFileSystem: { type: "a(ss)", data: [] },
        InaccessiblePaths: { type: "as", data: [] },
        ExecStartPre: { type: "a(sasbttttuii)", data: [] },
        ExecStop: { type: "a(sasbttttuii)", data: [] },
        ExecStopPost: { type: "a(sasbttttuii)", data: [] },
        PrivateTmp: { type: "b", data: false },
        ProtectHome: { type: "s", data: "no" },
      };

      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) {
          delete props[key];
        } else {
          props[key] = value;
        }
      }

      return `${JSON.stringify({ type: "a{sv}", data: [props] })}\n`;
    };

    const managerPidJson = `${JSON.stringify({
      type: "u",
      data: [4242],
    })}\n`;

    const loadUnitJson = `${JSON.stringify({
      type: "o",
      data: ["/org/freedesktop/systemd1/unit/stargate_2eservice"],
    })}\n`;

    const writeFakeProc = async (
      name: string,
      options: {
        selfNs?: string;
        managerNs?: string;
        differentRoot?: boolean;
        selfMountinfo?: string;
        managerMountinfo?: string;
        extraPids?: readonly string[];
      } = {},
    ) => {
      const procRoot = join(directory, `bun-proc-${name}`);
      const sharedRoot = join(procRoot, "fs-root-a");
      const otherRoot = join(procRoot, "fs-root-b");
      await mkdir(sharedRoot, { recursive: true });
      await mkdir(otherRoot, { recursive: true });

      const defaultMountinfo = "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";

      const writePidEntry = async (
        pidDir: string,
        ns: string,
        rootTarget: string,
        mountinfo: string,
      ) => {
        await mkdir(join(procRoot, pidDir, "ns"), { recursive: true });
        await symlink(ns, join(procRoot, pidDir, "ns", "mnt"));
        await symlink(rootTarget, join(procRoot, pidDir, "root"));
        await writeFile(join(procRoot, pidDir, "mountinfo"), mountinfo);
      };

      await writePidEntry(
        "self",
        options.selfNs ?? "mnt:[4026531841]",
        sharedRoot,
        options.selfMountinfo ?? defaultMountinfo,
      );
      await writePidEntry(
        "4242",
        options.managerNs ?? "mnt:[4026531841]",
        options.differentRoot ? otherRoot : sharedRoot,
        options.managerMountinfo ?? defaultMountinfo,
      );

      for (const extraPid of options.extraPids ?? []) {
        await writePidEntry(
          extraPid,
          options.managerNs ?? "mnt:[4026531841]",
          sharedRoot,
          options.managerMountinfo ?? defaultMountinfo,
        );
      }

      return procRoot;
    };

    // Even with a 1.5.0 updater, a gateway unit still pinned to Bun 1.4.4 fails
    // Staging as migration-required on both fresh and reused releases.
    const gatewayRunner = (
      gatewayBunPaths: readonly string[],
      versions: Readonly<Record<string, string>>,
      probed?: string[],
      propOverrides?: Record<
        string,
        { type: string; data: unknown } | undefined
      >,
    ): CommandRunner => ({
      async run(command, options) {
        if (
          command[0] === "busctl" &&
          command[7] === "GetConnectionUnixProcessID"
        ) {
          return { code: 0, stdout: managerPidJson, stderr: "" };
        }

        if (command[0] === "busctl" && command[7] === "LoadUnit") {
          return { code: 0, stdout: loadUnitJson, stderr: "" };
        }

        if (command[0] === "busctl" && command[7] === "GetAll") {
          return {
            code: 0,
            stdout: servicePropsJson(gatewayBunPaths, propOverrides),
            stderr: "",
          };
        }

        const executable = command[0];

        if (
          executable !== undefined &&
          command[1] === "--version" &&
          executable in versions
        ) {
          probed?.push(executable);

          return { code: 0, stdout: `${versions[executable]}\n`, stderr: "" };
        }

        return runner.run(command, options);
      },
    });

    const mixedRoot = await newRoot("bun-mixed-gateway");

    const procRoot = await writeFakeProc("proc-same", {
      extraPids: ["0", "1.5"],
    });

    const procDiffNs = await writeFakeProc("proc-diff-ns", {
      selfNs: "mnt:[4026539999]",
    });

    const procDiffRoot = await writeFakeProc("proc-diff-root", {
      differentRoot: true,
    });

    const procDiffMountId = await writeFakeProc("proc-diff-mount-id", {
      selfMountinfo: "99 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n",
    });

    // Stacked mounts on `/`: manager rooted at lower mount (10) sees both 10
    // And 99, while updater rooted at upper mount (99) sees only 99.
    const procStackedRoot = await writeFakeProc("proc-stacked-root", {
      selfMountinfo: "99 10 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n",
      managerMountinfo:
        "10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
        "99 10 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n",
    });

    const fakeBins = join(directory, "bun-gateway-fake-bins");
    await mkdir(fakeBins, { recursive: true });
    const fakeBinRoot = await realpath(fakeBins);

    const writeFakeBinary = async (
      relativePath: string,
      content: Uint8Array | string = new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
    ) => {
      const fullPath = join(fakeBinRoot, relativePath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
      await chmod(fullPath, 0o755);

      return fullPath;
    };

    const bunOld = await writeFakeBinary("bun-1.4.4/bin/bun");
    const bunNew = await writeFakeBinary("bun-1.5.0/bin/bun");
    const bunSuffixedOld = await writeFakeBinary("suffixed/bin/bun-1.4.4");
    const bunSemicolonDecoy = await writeFakeBinary("bun");
    const bunSemicolonOld = await writeFakeBinary("bun;old/bin/bun");

    const bunShellWrapper = await writeFakeBinary(
      "shell-wrapper/bun",
      "#!/bin/sh\necho 1.5.0\n",
    );

    const miseReal = await writeFakeBinary("mise/mise");
    const miseShim = join(fakeBinRoot, "shims/bun");
    await mkdir(dirname(miseShim), { recursive: true });
    await symlink(miseReal, miseShim);
    const bunSymlinkOld = join(fakeBinRoot, "symlink-old/bun");
    await mkdir(dirname(bunSymlinkOld), { recursive: true });
    await symlink(bunSuffixedOld, bunSymlinkOld);
    const bunSymlinkNew = join(fakeBinRoot, "symlink-new/bun");
    await mkdir(dirname(bunSymlinkNew), { recursive: true });
    await symlink(bunNew, bunSymlinkNew);
    const nonBunWrapper = await writeFakeBinary("wrappers/start-stargate.sh");
    const bunPrefixedWrapper = await writeFakeBinary("wrappers/bun-wrapper.sh");

    const bunInsideCurrent = join(mixedRoot, "current", "bin", "bun");
    await mkdir(dirname(bunInsideCurrent), { recursive: true });
    await writeFile(bunInsideCurrent, new Uint8Array([0x7f, 0x45, 0x4c, 0x46]));
    await chmod(bunInsideCurrent, 0o755);

    const bunCurrentBridge = join(mixedRoot, "current", "bin", "bun-link");
    await symlink(bunNew, bunCurrentBridge);
    const bunViaCurrent = join(fakeBinRoot, "via-current", "bun");
    await mkdir(dirname(bunViaCurrent), { recursive: true });
    await symlink(bunCurrentBridge, bunViaCurrent);

    const bunTrailingSlashLink = join(fakeBinRoot, "trailing-slash", "bun");
    await mkdir(dirname(bunTrailingSlashLink), { recursive: true });
    await symlink(`${bunNew}/`, bunTrailingSlashLink);

    const bunProcSelfLink = join(fakeBinRoot, "proc-self", "bun");
    await mkdir(dirname(bunProcSelfLink), { recursive: true });
    await symlink("/proc/self/exe", bunProcSelfLink);

    const bunDevLink = join(fakeBinRoot, "dev-link", "bun");
    await mkdir(dirname(bunDevLink), { recursive: true });
    await symlink("/dev/runtime/bin/bun", bunDevLink);

    const customProcDir = join(fakeBinRoot, "custom-proc");
    const customProcExe = join(customProcDir, "self", "exe");
    await mkdir(dirname(customProcExe), { recursive: true });
    await symlink(bunNew, customProcExe);
    const bunViaCustomProc = join(fakeBinRoot, "via-proc", "bun");
    await mkdir(dirname(bunViaCustomProc), { recursive: true });
    await symlink(customProcExe, bunViaCustomProc);

    const bindAliasRoot = join(fakeBinRoot, "bind-alias-root");
    const bunInBindAlias = await writeFakeBinary("bind-alias-root/bin/bun");
    const bindAliasSubdir = join(fakeBinRoot, "bind-alias-subdir");
    const bunInSubdirAlias = await writeFakeBinary("bind-alias-subdir/bun");
    const realMixedRoot = await realpath(mixedRoot);

    const escapeMount = (targetPath: string) =>
      targetPath.replaceAll(" ", "\\040");

    const bindMountLines =
      "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
      `54 29 8:1 ${escapeMount(realMixedRoot)} ${escapeMount(bindAliasRoot)} rw,relatime - ext4 /dev/sda1 rw\n` +
      `55 29 8:1 ${escapeMount(join(realMixedRoot, "releases", "old", "bin"))} ${escapeMount(bindAliasSubdir)} rw,relatime - ext4 /dev/sda1 rw\n` +
      `56 29 0:5 / ${escapeMount(customProcDir)} rw,nosuid,nodev,noexec - proc proc rw\n` +
      "57 29 0:4 net:[4026532200] /run/netns/docker rw - nsfs nsfs rw\n";

    const procWithBindMounts = await writeFakeProc("proc-bind-mounts", {
      selfMountinfo: bindMountLines,
      managerMountinfo: bindMountLines,
    });

    const procMalformedMountinfo = await writeFakeProc("proc-malformed", {
      selfMountinfo:
        "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\nnot-a-valid-mountinfo-line\n",
    });

    const procOrphanMountinfo = await writeFakeProc("proc-orphan", {
      selfMountinfo:
        "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
        "70 999 8:2 / /opt/orphan rw,relatime - ext4 /dev/sdb1 rw\n",
      managerMountinfo:
        "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
        "70 999 8:2 / /opt/orphan rw,relatime - ext4 /dev/sdb1 rw\n",
    });

    const procCyclicMountinfo = await writeFakeProc("proc-cyclic", {
      selfMountinfo:
        "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
        "70 71 8:2 / /opt/a rw,relatime - ext4 /dev/sdb1 rw\n" +
        "71 70 8:2 / /opt/a/b rw,relatime - ext4 /dev/sdb1 rw\n",
      managerMountinfo:
        "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
        "70 71 8:2 / /opt/a rw,relatime - ext4 /dev/sdb1 rw\n" +
        "71 70 8:2 / /opt/a/b rw,relatime - ext4 /dev/sdb1 rw\n",
    });

    const stackedParent = join(directory, "bun-stacked-srv");
    const stackedRoot = join(stackedParent, "stargate", "managed");
    await mkdir(stackedRoot, { recursive: true });
    const realStackedParent = await realpath(stackedParent);
    const hiddenAliasDir = join(fakeBinRoot, "hidden-mount-alias");
    const bunInHiddenAlias = await writeFakeBinary("hidden-mount-alias/bun");

    const hiddenMountLines =
      "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
      `40 29 8:2 / ${escapeMount(join(realStackedParent, "stargate"))} rw,relatime - ext4 /dev/sdb1 rw\n` +
      `45 29 8:6 / ${escapeMount(`${realStackedParent}-x`)} rw,relatime - ext4 /dev/sdf1 rw\n` +
      `41 29 8:3 / ${escapeMount(realStackedParent)} rw,relatime - ext4 /dev/sdc1 rw\n` +
      `42 29 8:3 /stargate/managed/releases/old/bin ${escapeMount(hiddenAliasDir)} rw,relatime - ext4 /dev/sdc1 rw\n`;

    const procHiddenMount = await writeFakeProc("proc-hidden-mount", {
      selfMountinfo: hiddenMountLines,
      managerMountinfo: hiddenMountLines,
    });

    const overmountAncestorLines =
      "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
      `41 29 8:2 / ${escapeMount(realStackedParent)} rw,relatime - ext4 /dev/sdb1 rw\n` +
      `40 41 8:5 / ${escapeMount(join(realStackedParent, "stargate"))} rw,relatime - ext4 /dev/sde1 rw\n` +
      `43 41 8:3 / ${escapeMount(realStackedParent)} rw,relatime - ext4 /dev/sdc1 rw\n` +
      `44 29 8:3 /stargate/managed/releases/old/bin ${escapeMount(hiddenAliasDir)} rw,relatime - ext4 /dev/sdc1 rw\n`;

    const procOvermountAncestor = await writeFakeProc(
      "proc-overmount-ancestor",
      {
        selfMountinfo: overmountAncestorLines,
        managerMountinfo: overmountAncestorLines,
      },
    );

    const mixedSettings = {
      ...config(mixedRoot, false),
      testCommand: ["bun", "-e", ""],
    };

    await expect(
      stageRelease({
        config: mixedSettings,
        release,
        headers,
        runner: gatewayRunner([bunOld], { [bunOld]: "1.4.4" }),
        runID: "bun-gateway-old-fresh",
        remaining: () => 300_000,
        signal: AbortSignal.timeout(10_000),
        gatewayUnit: "stargate.service",
        bunVersion: "1.5.0",
        procRoot,
      }),
    ).rejects.toMatchObject({ reason: "migration-required" });
    expect(bunCalls).toEqual([]);
    expect(
      await lstat(join(mixedRoot, "releases", "0.2.0")).catch(() => null),
    ).toBeNull();

    // Repointing the gateway unit to Bun 1.5.0 allows fresh staging; default
    // InstallCommand uses process.execPath while explicit testCommand stays verbatim.
    const mixedStaged = await stageRelease({
      config: mixedSettings,
      release,
      headers,
      runner: gatewayRunner([bunNew], { [bunNew]: "1.5.0" }),
      runID: "bun-gateway-new-fresh",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot,
    });

    expect(mixedStaged.reused).toBe(false);
    expect(bunCalls).toEqual([
      [process.execPath, "install", "--frozen-lockfile"],
      ["bun", "-e", ""],
    ]);

    // A symlink to a verified native bun binary (even under
    // ProtectHome=read-only and PrivateDevices=yes) resolves before probing.
    const symlinkNewProbes: string[] = [];

    const symlinkNewReused = await stageRelease({
      config: mixedSettings,
      release,
      headers,
      runner: gatewayRunner(
        [bunSymlinkNew],
        { [bunNew]: "1.5.0" },
        symlinkNewProbes,
        {
          ProtectHome: { type: "s", data: "read-only" },
          PrivateDevices: { type: "b", data: true },
        },
      ),
      runID: "bun-gateway-symlink-new",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot,
    });

    expect(symlinkNewReused.reused).toBe(true);
    expect(symlinkNewProbes).toEqual([bunNew]);

    // A path containing a semicolon probes the real executable rather than a
    // Truncated prefix such as <fakeBinRoot>/bun.
    const semicolonProbes: string[] = [];

    await expect(
      stageRelease({
        config: mixedSettings,
        release,
        headers,
        runner: gatewayRunner(
          [bunSemicolonOld],
          {
            [bunSemicolonDecoy]: "1.5.0",
            [bunSemicolonOld]: "1.4.4",
          },
          semicolonProbes,
        ),
        runID: "bun-gateway-semicolon-old",
        remaining: () => 300_000,
        signal: AbortSignal.timeout(10_000),
        gatewayUnit: "stargate.service",
        bunVersion: "1.5.0",
        procRoot,
      }),
    ).rejects.toMatchObject({ reason: "migration-required" });
    expect(semicolonProbes).toEqual([bunSemicolonOld]);

    // ...and reuse still rejects if the gateway unit points back to 1.4.4,
    // Uses a version-suffixed binary or symlink to bun-1.4.4, runs a shell
    // Wrapper or mise shim even when named `bun`, has multiple ExecStart
    // Entries, or cannot be inspected via busctl.
    const unprobedRejects: string[] = [];

    for (const [runID, customRunner] of [
      [
        "bun-gateway-old-reused",
        gatewayRunner([bunOld], { [bunOld]: "1.4.4" }),
      ],
      [
        "bun-gateway-suffixed-old",
        gatewayRunner([bunSuffixedOld], { [bunSuffixedOld]: "1.4.4" }),
      ],
      [
        "bun-gateway-symlink-old",
        gatewayRunner([bunSymlinkOld], { [bunSuffixedOld]: "1.4.4" }),
      ],
      [
        "bun-gateway-shell-wrapper-named-bun",
        gatewayRunner(
          [bunShellWrapper],
          { [bunShellWrapper]: "1.5.0" },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-mise-shim-named-bun",
        gatewayRunner(
          [miseShim],
          { [miseShim]: "1.5.0", [miseReal]: "1.5.0" },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-wrapper",
        gatewayRunner(
          [nonBunWrapper],
          { [nonBunWrapper]: "1.5.0" },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-bun-prefixed-wrapper",
        gatewayRunner(
          [bunPrefixedWrapper],
          { [bunPrefixedWrapper]: "1.5.0" },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-bare-bun",
        gatewayRunner(["bun"], { bun: "1.5.0" }, unprobedRejects),
      ],
      [
        "bun-gateway-relative-bun",
        gatewayRunner(["./bin/bun"], { "./bin/bun": "1.5.0" }, unprobedRejects),
      ],
      [
        "bun-gateway-multi-execstart",
        gatewayRunner(
          [bunOld, bunNew],
          {
            [bunOld]: "1.4.4",
            [bunNew]: "1.5.0",
          },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-busctl-failed",
        {
          async run(command, options) {
            if (command[0] === "busctl") {
              return { code: 1, stdout: "", stderr: "no user bus" };
            }

            return runner.run(command, options);
          },
        } satisfies CommandRunner,
      ],
      [
        "bun-gateway-bind-paths",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          BindPaths: { type: "a(ssbt)", data: [[bunOld, bunNew, false, 0]] },
        }),
      ],
      [
        "bun-gateway-bind-ro-paths",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          BindReadOnlyPaths: {
            type: "a(ssbt)",
            data: [[bunOld, bunNew, false, 0]],
          },
        }),
      ],
      [
        "bun-gateway-root-directory",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          RootDirectory: { type: "s", data: "/srv/chroot" },
        }),
      ],
      [
        "bun-gateway-root-image",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          RootImage: { type: "s", data: "/srv/root.raw" },
        }),
      ],
      [
        "bun-gateway-root-mstack",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          RootMStack: { type: "s", data: "/srv/mstack" },
        }),
      ],
      [
        "bun-gateway-temp-fs",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          TemporaryFileSystem: { type: "a(ss)", data: [["/opt", ""]] },
        }),
      ],
      [
        "bun-gateway-inaccessible-paths",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          InaccessiblePaths: { type: "as", data: [dirname(bunNew)] },
        }),
      ],
      [
        "bun-gateway-missing-inaccessible-paths",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          InaccessiblePaths: undefined,
        }),
      ],
      [
        "bun-gateway-no-exec-paths",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          NoExecPaths: { type: "as", data: [dirname(bunNew)] },
        }),
      ],
      [
        "bun-gateway-exec-paths",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExecPaths: { type: "as", data: ["/usr/bin"] },
        }),
      ],
      [
        "bun-gateway-private-tmp-ex",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          PrivateTmpEx: { type: "s", data: "disconnected" },
        }),
      ],
      [
        "bun-gateway-dev-path",
        gatewayRunner(
          ["/dev/runtime/bin/bun"],
          { "/dev/runtime/bin/bun": "1.5.0" },
          unprobedRejects,
          { PrivateDevices: { type: "b", data: true } },
        ),
      ],
      [
        "bun-gateway-dev-symlink",
        gatewayRunner(
          [bunDevLink],
          { [bunDevLink]: "1.5.0", "/dev/runtime/bin/bun": "1.5.0" },
          unprobedRejects,
          { PrivateDevices: { type: "b", data: true } },
        ),
      ],
      [
        "bun-gateway-missing-private-tmp",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          PrivateTmp: undefined,
        }),
      ],
      [
        "bun-gateway-missing-protect-home",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ProtectHome: undefined,
        }),
      ],
      [
        "bun-gateway-exec-start-pre",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExecStartPre: {
            type: "a(sasbttttuii)",
            data: [
              [
                "/bin/sh",
                ["/bin/sh", "-c", "cp /old/bun /new/bun"],
                false,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
              ],
            ],
          },
        }),
      ],
      [
        "bun-gateway-exec-stop",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExecStop: {
            type: "a(sasbttttuii)",
            data: [
              [
                "/bin/sh",
                ["/bin/sh", "-c", "true"],
                false,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
              ],
            ],
          },
        }),
      ],
      [
        "bun-gateway-exec-stop-post",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExecStopPost: {
            type: "a(sasbttttuii)",
            data: [
              [
                "/bin/sh",
                ["/bin/sh", "-c", "true"],
                false,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
              ],
            ],
          },
        }),
      ],
      [
        "bun-gateway-exec-condition",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExecCondition: {
            type: "a(sasbttttuii)",
            data: [
              [
                "/bin/sh",
                ["/bin/sh", "-c", "true"],
                false,
                0,
                0,
                0,
                0,
                0,
                0,
                0,
              ],
            ],
          },
        }),
      ],
      [
        "bun-gateway-missing-exec-start-pre",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExecStartPre: undefined,
        }),
      ],
      [
        "bun-gateway-mount-images",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          MountImages: {
            type: "a(ssba(ss))",
            data: [["/img", "/opt", false, []]],
          },
        }),
      ],
      [
        "bun-gateway-extension-images",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExtensionImages: {
            type: "a(sba(ss))",
            data: [["/ext.raw", false, []]],
          },
        }),
      ],
      [
        "bun-gateway-extension-dirs",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ExtensionDirectories: { type: "as", data: ["/srv/ext"] },
        }),
      ],
      [
        "bun-gateway-protect-home-tmpfs",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ProtectHome: { type: "s", data: "tmpfs" },
        }),
      ],
      [
        "bun-gateway-protect-home-yes",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          ProtectHome: { type: "s", data: "yes" },
        }),
      ],
      [
        "bun-gateway-inside-current",
        gatewayRunner(
          [bunInsideCurrent],
          {
            [bunInsideCurrent]: "1.5.0",
            [await realpath(bunInsideCurrent)]: "1.5.0",
          },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-via-current-symlink",
        gatewayRunner(
          [bunViaCurrent],
          {
            [bunViaCurrent]: "1.5.0",
            [bunNew]: "1.5.0",
          },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-trailing-slash-symlink",
        gatewayRunner(
          [bunTrailingSlashLink],
          {
            [bunTrailingSlashLink]: "1.5.0",
            [bunNew]: "1.5.0",
          },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-proc-self-exe",
        gatewayRunner(
          [bunProcSelfLink],
          {
            [bunProcSelfLink]: "1.5.0",
            [process.execPath]: "1.5.0",
            [await realpath(process.execPath)]: "1.5.0",
          },
          unprobedRejects,
        ),
      ],
      [
        "bun-gateway-private-tmp",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          PrivateTmp: { type: "b", data: true },
        }),
      ],
      [
        "bun-gateway-zero-manager-pid",
        {
          async run(command, options) {
            if (
              command[0] === "busctl" &&
              command[7] === "GetConnectionUnixProcessID"
            ) {
              return {
                code: 0,
                stdout: '{"type":"u","data":[0]}\n',
                stderr: "",
              };
            }

            if (command[0] === "busctl" && command[7] === "LoadUnit") {
              return { code: 0, stdout: loadUnitJson, stderr: "" };
            }

            if (command[0] === "busctl" && command[7] === "GetAll") {
              return {
                code: 0,
                stdout: servicePropsJson([bunNew]),
                stderr: "",
              };
            }

            if (command[0] === bunNew && command[1] === "--version") {
              unprobedRejects.push(bunNew);

              return { code: 0, stdout: "1.5.0\n", stderr: "" };
            }

            return runner.run(command, options);
          },
        } satisfies CommandRunner,
      ],
      [
        "bun-gateway-nonint-manager-pid",
        {
          async run(command, options) {
            if (
              command[0] === "busctl" &&
              command[7] === "GetConnectionUnixProcessID"
            ) {
              return {
                code: 0,
                stdout: '{"type":"u","data":[1.5]}\n',
                stderr: "",
              };
            }

            if (command[0] === "busctl" && command[7] === "LoadUnit") {
              return { code: 0, stdout: loadUnitJson, stderr: "" };
            }

            if (command[0] === "busctl" && command[7] === "GetAll") {
              return {
                code: 0,
                stdout: servicePropsJson([bunNew]),
                stderr: "",
              };
            }

            if (command[0] === bunNew && command[1] === "--version") {
              unprobedRejects.push(bunNew);

              return { code: 0, stdout: "1.5.0\n", stderr: "" };
            }

            return runner.run(command, options);
          },
        } satisfies CommandRunner,
      ],
      [
        "bun-gateway-bad-manager-pid-type",
        {
          async run(command, options) {
            if (
              command[0] === "busctl" &&
              command[7] === "GetConnectionUnixProcessID"
            ) {
              return {
                code: 0,
                stdout: '{"type":"s","data":"bad"}\n',
                stderr: "",
              };
            }

            return runner.run(command, options);
          },
        } satisfies CommandRunner,
      ],
      [
        "bun-gateway-missing-mount-prop",
        gatewayRunner([bunNew], { [bunNew]: "1.5.0" }, unprobedRejects, {
          BindPaths: undefined,
        }),
      ],
      [
        "bun-gateway-get-all-failed",
        {
          async run(command, options) {
            if (
              command[0] === "busctl" &&
              command[7] === "GetConnectionUnixProcessID"
            ) {
              return { code: 0, stdout: managerPidJson, stderr: "" };
            }

            if (command[0] === "busctl" && command[7] === "LoadUnit") {
              return { code: 0, stdout: loadUnitJson, stderr: "" };
            }

            if (command[0] === "busctl" && command[7] === "GetAll") {
              return { code: 1, stdout: "", stderr: "unknown interface" };
            }

            return runner.run(command, options);
          },
        } satisfies CommandRunner,
      ],
      [
        "bun-gateway-bad-unit-path",
        {
          async run(command, options) {
            if (
              command[0] === "busctl" &&
              command[7] === "GetConnectionUnixProcessID"
            ) {
              return { code: 0, stdout: managerPidJson, stderr: "" };
            }

            if (command[0] === "busctl" && command[7] === "LoadUnit") {
              return {
                code: 0,
                stdout: '{"type":"o","data":["/unexpected/path"]}\n',
                stderr: "",
              };
            }

            if (command[0] === "busctl" && command[7] === "GetAll") {
              return {
                code: 0,
                stdout: servicePropsJson([bunNew]),
                stderr: "",
              };
            }

            if (command[0] === bunNew && command[1] === "--version") {
              unprobedRejects.push(bunNew);

              return { code: 0, stdout: "1.5.0\n", stderr: "" };
            }

            return runner.run(command, options);
          },
        } satisfies CommandRunner,
      ],
      [
        "bun-gateway-bad-json",
        {
          async run(command, options) {
            if (
              command[0] === "busctl" &&
              command[7] === "GetConnectionUnixProcessID"
            ) {
              return { code: 0, stdout: managerPidJson, stderr: "" };
            }

            if (command[0] === "busctl" && command[7] === "LoadUnit") {
              return { code: 0, stdout: loadUnitJson, stderr: "" };
            }

            if (command[0] === "busctl" && command[7] === "GetAll") {
              return {
                code: 0,
                stdout: '{"type":"s","data":"bad"}\n',
                stderr: "",
              };
            }

            return runner.run(command, options);
          },
        } satisfies CommandRunner,
      ],
      ["bun-gateway-empty-execstart", gatewayRunner([], {})],
    ] as const) {
      await expect(
        stageRelease({
          config: mixedSettings,
          release,
          headers,
          runner: customRunner,
          runID,
          remaining: () => 300_000,
          signal: AbortSignal.timeout(10_000),
          gatewayUnit: "stargate.service",
          bunVersion: "1.5.0",
          procRoot,
        }),
      ).rejects.toMatchObject({ reason: "migration-required" });
    }

    // Updater mount namespace, root directory, or root mount ID mismatches
    // (including stacked mounts on `/`) against systemd --user also fail
    // Closed without probing.
    for (const [runID, badProcRoot] of [
      ["bun-updater-diff-mount-ns", procDiffNs],
      ["bun-updater-diff-root", procDiffRoot],
      ["bun-updater-diff-root-mount-id", procDiffMountId],
      ["bun-updater-stacked-root", procStackedRoot],
      ["bun-updater-malformed-mountinfo", procMalformedMountinfo],
      ["bun-updater-orphan-mountinfo", procOrphanMountinfo],
      ["bun-updater-cyclic-mountinfo", procCyclicMountinfo],
      ["bun-updater-missing-proc", join(mixedRoot, "missing-proc")],
    ] as const) {
      await expect(
        stageRelease({
          config: mixedSettings,
          release,
          headers,
          runner: gatewayRunner(
            [bunNew],
            { [bunNew]: "1.5.0" },
            unprobedRejects,
          ),
          runID,
          remaining: () => 300_000,
          signal: AbortSignal.timeout(10_000),
          gatewayUnit: "stargate.service",
          bunVersion: "1.5.0",
          procRoot: badProcRoot,
        }),
      ).rejects.toMatchObject({ reason: "migration-required" });
    }

    // Bind-mount aliases of the managed install root or any release
    // Subdirectory (from mountinfo) and symlinks traversing a procfs mount
    // Must all fail closed without probing.
    for (const [runID, aliasPath] of [
      ["bun-gateway-bind-alias-root", bunInBindAlias],
      ["bun-gateway-bind-alias-subdir", bunInSubdirAlias],
      ["bun-gateway-custom-proc-symlink", bunViaCustomProc],
    ] as const) {
      await expect(
        stageRelease({
          config: mixedSettings,
          release,
          headers,
          runner: gatewayRunner(
            [aliasPath],
            { [aliasPath]: "1.5.0", [bunNew]: "1.5.0" },
            unprobedRejects,
          ),
          runID,
          remaining: () => 300_000,
          signal: AbortSignal.timeout(10_000),
          gatewayUnit: "stargate.service",
          bunVersion: "1.5.0",
          procRoot: procWithBindMounts,
        }),
      ).rejects.toMatchObject({ reason: "migration-required" });
    }

    expect(unprobedRejects).toEqual([]);

    // Unrelated Bun paths still succeed when mountinfo includes nsfs entries,
    // Proc mounts, and release bind mounts elsewhere.
    const unrelatedWithBindMounts = await stageRelease({
      config: mixedSettings,
      release,
      headers,
      runner: gatewayRunner([bunNew], { [bunNew]: "1.5.0" }),
      runID: "bun-gateway-unrelated-with-bind-mounts",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot: procWithBindMounts,
    });

    expect(unrelatedWithBindMounts.reused).toBe(true);

    // A hidden mount under an overmounted ancestor must not mask the visible
    // Ancestor filesystem's bind-mount alias of a release subdirectory, while
    // Unrelated Bun paths still stage cleanly under the same mount table.
    const stackedSettings = {
      ...config(stackedRoot, false),
      testCommand: ["bun", "-e", ""],
    };

    for (const [runID, stackedProc] of [
      ["bun-gateway-hidden-sibling-mount", procHiddenMount],
      ["bun-gateway-overmounted-ancestor", procOvermountAncestor],
    ] as const) {
      await expect(
        stageRelease({
          config: stackedSettings,
          release,
          headers,
          runner: gatewayRunner(
            [bunInHiddenAlias],
            { [bunInHiddenAlias]: "1.5.0" },
            unprobedRejects,
          ),
          runID,
          remaining: () => 300_000,
          signal: AbortSignal.timeout(10_000),
          gatewayUnit: "stargate.service",
          bunVersion: "1.5.0",
          procRoot: stackedProc,
        }),
      ).rejects.toMatchObject({ reason: "migration-required" });
    }

    expect(unprobedRejects).toEqual([]);

    const stagedUnderHiddenMount = await stageRelease({
      config: stackedSettings,
      release,
      headers,
      runner: gatewayRunner([bunNew], { [bunNew]: "1.5.0" }),
      runID: "bun-gateway-unrelated-under-hidden-mount",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot: procHiddenMount,
    });

    expect(stagedUnderHiddenMount.reused).toBe(false);

    // An overmounted bind-mount source path on a different disk is not an alias
    // Of the release root and must not falsely reject an unrelated Bun binary.
    const overmountedSourceDir = join(fakeBinRoot, "overmounted-storage");

    const bunOnOvermountedDisk = await writeFakeBinary(
      "overmounted-storage/stargate/bin/bun",
    );

    const mirrorBase = join(directory, "bun-mirror");
    const mirrorReleaseRoot = join(mirrorBase, "stargate");
    await mkdir(mirrorReleaseRoot, { recursive: true });
    const realMirrorBase = await realpath(mirrorBase);

    const overmountedSourceLines =
      "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
      `70 29 8:1 ${escapeMount(overmountedSourceDir)} ${escapeMount(realMirrorBase)} rw,relatime - ext4 /dev/sda1 rw\n` +
      `71 29 8:7 / ${escapeMount(overmountedSourceDir)} rw,relatime - ext4 /dev/sdg1 rw\n`;

    const procOvermountedSource = await writeFakeProc(
      "proc-overmounted-source",
      {
        selfMountinfo: overmountedSourceLines,
        managerMountinfo: overmountedSourceLines,
      },
    );

    const mirrorStaged = await stageRelease({
      config: {
        ...config(mirrorReleaseRoot, false),
        testCommand: ["bun", "-e", ""],
      },
      release,
      headers,
      runner: gatewayRunner([bunOnOvermountedDisk], {
        [bunOnOvermountedDisk]: "1.5.0",
      }),
      runID: "bun-gateway-overmounted-source-disk",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot: procOvermountedSource,
    });

    expect(mirrorStaged.reused).toBe(false);

    // Conversely, if a release subdirectory is bind-mounted elsewhere and then
    // Overmounted inside the release root by a different disk, the old bind
    // Mount is no longer reachable from the visible release tree and succeeds;
    // Meanwhile, a live ancestor bind mount of the release root's parent still
    // Rejects aliases projected into it without probing.
    const toolsBindDir = join(fakeBinRoot, "overmounted-tools-bind");

    const bunInDetachedTools = await writeFakeBinary(
      "overmounted-tools-bind/bun",
    );

    const parentAliasDir = join(fakeBinRoot, "ancestor-parent-alias");

    const bunInParentAlias = await writeFakeBinary(
      "ancestor-parent-alias/stargate/releases/old/bin/bun",
    );

    const realMirrorReleaseRoot = await realpath(mirrorReleaseRoot);

    const inverseAndAncestorLines =
      "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
      `72 29 8:1 ${escapeMount(join(realMirrorReleaseRoot, "tools"))} ${escapeMount(toolsBindDir)} rw,relatime - ext4 /dev/sda1 rw\n` +
      `73 29 8:8 / ${escapeMount(join(realMirrorReleaseRoot, "tools"))} rw,relatime - ext4 /dev/sdh1 rw\n` +
      `74 29 8:1 ${escapeMount(realMirrorBase)} ${escapeMount(parentAliasDir)} rw,relatime - ext4 /dev/sda1 rw\n`;

    const procInverseAndAncestor = await writeFakeProc(
      "proc-inverse-and-ancestor",
      {
        selfMountinfo: inverseAndAncestorLines,
        managerMountinfo: inverseAndAncestorLines,
      },
    );

    const detachedToolsReused = await stageRelease({
      config: {
        ...config(mirrorReleaseRoot, false),
        testCommand: ["bun", "-e", ""],
      },
      release,
      headers,
      runner: gatewayRunner([bunInDetachedTools], {
        [bunInDetachedTools]: "1.5.0",
      }),
      runID: "bun-gateway-detached-overmounted-subdir-bind",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot: procInverseAndAncestor,
    });

    expect(detachedToolsReused.reused).toBe(true);

    await expect(
      stageRelease({
        config: {
          ...config(mirrorReleaseRoot, false),
          testCommand: ["bun", "-e", ""],
        },
        release,
        headers,
        runner: gatewayRunner(
          [bunInParentAlias],
          { [bunInParentAlias]: "1.5.0" },
          unprobedRejects,
        ),
        runID: "bun-gateway-projected-ancestor-alias",
        remaining: () => 300_000,
        signal: AbortSignal.timeout(10_000),
        gatewayUnit: "stargate.service",
        bunVersion: "1.5.0",
        procRoot: procInverseAndAncestor,
      }),
    ).rejects.toMatchObject({ reason: "migration-required" });
    expect(unprobedRejects).toEqual([]);

    // When `<root>/releases` (or `current`) is a symlink to another directory,
    // Direct paths and bind-mount aliases of its subdirectories must fail
    // Closed without probing, while unrelated Bun paths still stage cleanly.
    const symlinkedRoot = join(directory, "bun-symlinked-releases-root");
    const externalReleases = join(directory, "bun-external-releases");
    const externalCurrent = join(directory, "bun-external-current");
    const externalPrevious = join(directory, "bun-external-previous");
    await mkdir(symlinkedRoot, { recursive: true });
    await mkdir(join(externalReleases, "1.2.0", "bin"), { recursive: true });
    await mkdir(join(externalCurrent, "bin"), { recursive: true });
    await mkdir(join(externalPrevious, "bin"), { recursive: true });
    await symlink(externalReleases, join(symlinkedRoot, "releases"));
    await symlink(externalCurrent, join(symlinkedRoot, "current"));
    await symlink(externalPrevious, join(symlinkedRoot, "previous"));
    const realExternalReleases = await realpath(externalReleases);
    const realExternalCurrent = await realpath(externalCurrent);
    const realExternalPrevious = await realpath(externalPrevious);

    const bunDirectInExternalReleases = join(
      realExternalReleases,
      "1.2.0",
      "bin",
      "bun",
    );

    await writeFile(
      bunDirectInExternalReleases,
      new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
    );
    await chmod(bunDirectInExternalReleases, 0o755);

    const externalReleasesBindDir = join(fakeBinRoot, "ext-releases-bind");

    const bunInExternalReleasesBind = await writeFakeBinary(
      "ext-releases-bind/bun",
    );

    const externalCurrentBindDir = join(fakeBinRoot, "ext-current-bind");

    const bunInExternalCurrentBind = await writeFakeBinary(
      "ext-current-bind/bun",
    );

    const externalPreviousBindDir = join(fakeBinRoot, "ext-previous-bind");

    const bunInExternalPreviousBind = await writeFakeBinary(
      "ext-previous-bind/bun",
    );

    const symlinkedReleasesMountLines =
      "29 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n" +
      `60 29 8:1 ${escapeMount(join(realExternalReleases, "1.2.0", "bin"))} ${escapeMount(externalReleasesBindDir)} rw,relatime - ext4 /dev/sda1 rw\n` +
      `61 29 8:1 ${escapeMount(join(realExternalCurrent, "bin"))} ${escapeMount(externalCurrentBindDir)} rw,relatime - ext4 /dev/sda1 rw\n` +
      `62 29 8:1 ${escapeMount(join(realExternalPrevious, "bin"))} ${escapeMount(externalPreviousBindDir)} rw,relatime - ext4 /dev/sda1 rw\n`;

    const procSymlinkedReleases = await writeFakeProc(
      "proc-symlinked-releases",
      {
        selfMountinfo: symlinkedReleasesMountLines,
        managerMountinfo: symlinkedReleasesMountLines,
      },
    );

    const symlinkedSettings = {
      ...config(symlinkedRoot, false),
      testCommand: ["bun", "-e", ""],
    };

    for (const [runID, aliasPath] of [
      ["bun-gateway-symlinked-releases-direct", bunDirectInExternalReleases],
      ["bun-gateway-symlinked-releases-bind", bunInExternalReleasesBind],
      ["bun-gateway-symlinked-current-bind", bunInExternalCurrentBind],
      ["bun-gateway-symlinked-previous-bind", bunInExternalPreviousBind],
    ] as const) {
      await expect(
        stageRelease({
          config: symlinkedSettings,
          release,
          headers,
          runner: gatewayRunner(
            [aliasPath],
            { [aliasPath]: "1.5.0" },
            unprobedRejects,
          ),
          runID,
          remaining: () => 300_000,
          signal: AbortSignal.timeout(10_000),
          gatewayUnit: "stargate.service",
          bunVersion: "1.5.0",
          procRoot: procSymlinkedReleases,
        }),
      ).rejects.toMatchObject({ reason: "migration-required" });
    }

    expect(unprobedRejects).toEqual([]);

    const stagedWithSymlinkedReleases = await stageRelease({
      config: symlinkedSettings,
      release,
      headers,
      runner: gatewayRunner([bunNew], { [bunNew]: "1.5.0" }),
      runID: "bun-gateway-unrelated-symlinked-releases",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot: procSymlinkedReleases,
    });

    expect(stagedWithSymlinkedReleases.reused).toBe(false);

    // Explicitly configuring ["bun", "install", "--frozen-lockfile"] or
    // ["bun", "test"] preserves those commands verbatim rather than rewriting
    // Them to process.execPath.
    const explicitRoot = await newRoot("bun-explicit-commands");

    const explicitParsed = Schema.decodeUnknownSync(maintenanceSchema)({
      stargate: {
        root: explicitRoot,
        installCommand: ["bun", "install", "--frozen-lockfile"],
        testCommand: ["bun", "test"],
      },
    }).stargate;

    if (!explicitParsed) {
      throw new Error("missing explicit release configuration");
    }

    bunCalls.length = 0;

    await stageRelease({
      config: {
        ...config(explicitRoot, false),
        installCommand: explicitParsed.installCommand,
        testCommand: explicitParsed.testCommand,
      },
      release,
      headers,
      runner: gatewayRunner([bunNew], { [bunNew]: "1.5.0" }),
      runID: "bun-explicit-default-match",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      bunVersion: "1.5.0",
      procRoot,
    });

    expect(bunCalls).toEqual([
      ["bun", "install", "--frozen-lockfile"],
      ["bun", "test"],
    ]);

    // Even when the gateway unit executes process.execPath directly, staging
    // Still probes the binary on disk so an in-place downgrade fails closed.
    const realExecPath = await realpath(process.execPath);
    const replacedExecProbes: string[] = [];

    await expect(
      stageRelease({
        config: mixedSettings,
        release,
        headers,
        runner: gatewayRunner(
          [process.execPath],
          { [process.execPath]: "1.4.4", [realExecPath]: "1.4.4" },
          replacedExecProbes,
        ),
        runID: "bun-gateway-same-binary-replaced",
        remaining: () => 300_000,
        signal: AbortSignal.timeout(10_000),
        gatewayUnit: "stargate.service",
        procRoot,
      }),
    ).rejects.toMatchObject({ reason: "migration-required" });
    expect(replacedExecProbes).toEqual([realExecPath]);

    const sameBinaryProbes: string[] = [];

    const sameBinaryReused = await stageRelease({
      config: mixedSettings,
      release,
      headers,
      runner: gatewayRunner(
        [process.execPath],
        { [process.execPath]: Bun.version, [realExecPath]: Bun.version },
        sameBinaryProbes,
      ),
      runID: "bun-gateway-same-binary",
      remaining: () => 300_000,
      signal: AbortSignal.timeout(10_000),
      gatewayUnit: "stargate.service",
      procRoot,
    });

    expect(sameBinaryReused.reused).toBe(true);
    expect(sameBinaryProbes).toEqual([realExecPath]);
  });
});
