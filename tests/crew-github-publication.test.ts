import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishWorktree } from "../plugins/opencode/github/publication";
import { type GitHubAdapter, type JsonObject } from "../scripts/github-wire";

async function withStagedChange(
  run: (directory: string, head: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "crew-github-"));

  async function git(...args: string[]) {
    const child = Bun.spawnSync(
      [
        "/usr/bin/git",
        "-C",
        directory,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );

    expect(child.exitCode).toBe(0);

    return child.stdout.toString().trim();
  }

  try {
    await git("init", "--initial-branch=main");
    await git("commit", "--allow-empty", "-m", "Base");
    const head = await git("rev-parse", "HEAD");
    await git("switch", "-c", "fix/TASK-42-changes");
    await writeFile(join(directory, "changes.bin"), Buffer.from([0, 0xff, 3]));
    await git("add", "changes.bin");
    await writeFile(join(directory, "changes.bin"), "unstaged content");

    await run(directory, head);

    expect(await git("rev-parse", "HEAD")).toBe(head);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const branch = "fix/TASK-42-changes";
const oid = "a".repeat(40);
const url = `https://github.com/example/project/commit/${oid}`;

function fixture(
  head: string,
  options: {
    remoteHead?: string;
    protectedBranch?: boolean;
    classicProtection?: boolean;
    rules?: readonly string[];
    exists?: boolean;
    signed?: boolean;
    duringMint?: () => Promise<void>;
  } = {},
) {
  const writes: [string, JsonObject | undefined][] = [];
  let exists = options.exists ?? true;

  const adapter: GitHubAdapter = {
    policy: {
      organization: "example",
      caller: "fixture",
      app: "fixture",
      rank: "captain",
      home: "/home/fixture",
      readRepositories: ["project"],
      writeRepositories: ["project"],
      mergeRepositories: [],
      reviewMarker: "",
      captains: {},
      reviewModels: {},
      protectedBranches: ["main", "release/*"],
    },
    async json(repo, scope, path, init) {
      expect(repo).toBe("project");

      if (scope === "check") {
        if (path === "/repos/example/project") {
          return { full_name: "example/project", default_branch: "main" };
        }

        if (
          path === "/repos/example/project/rules/branches/fix%2FTASK-42-changes"
        ) {
          return (options.rules ?? []).map((type) => ({ type }));
        }

        expect(path).toBe(
          "/repos/example/project/branches/fix%2FTASK-42-changes",
        );

        return exists
          ? {
              name: branch,
              protected: options.protectedBranch ?? false,
              protection: {
                enabled:
                  options.classicProtection ?? options.protectedBranch ?? false,
              },
              commit: { sha: options.remoteHead ?? head },
            }
          : null;
      }

      expect(scope).toBe("publish");
      await options.duringMint?.();
      expect(init?.beforeWrite).toBeDefined();
      await init?.beforeWrite?.();
      writes.push([path, init?.body]);

      if (path === "/repos/example/project/git/refs") {
        exists = true;

        return { ref: `refs/heads/${branch}`, object: { sha: head } };
      }

      expect(path).toBe("/graphql");

      return {
        data: {
          createCommitOnBranch: {
            commit: {
              oid,
              url,
              signature: {
                isValid: true,
                wasSignedByGitHub: options.signed ?? true,
              },
            },
          },
        },
      };
    },
    git: () => {
      throw new Error("Remote Git is unavailable.");
    },
    diff: () => {
      throw new Error("Unused.");
    },
    proof: () => {
      throw new Error("Unused.");
    },
    proofs: () => {
      throw new Error("Unused.");
    },
  };

  return { adapter, writes };
}

test("publishes only staged bytes with the granted branch and compare-and-set head", () =>
  withStagedChange(async (directory, head) => {
    const { adapter, writes } = fixture(head, {
      exists: false,
      protectedBranch: true,
      classicProtection: false,
      rules: ["required_signatures", "copilot_code_review"],
    });

    const signal = AbortSignal.timeout(10_000);
    const guard = () => {};

    await expect(
      publishWorktree(
        adapter,
        "project",
        directory,
        branch,
        { headline: "Fix test case" },
        signal,
        guard,
      ),
    ).rejects.toThrow("creation explicitly");
    expect(writes).toEqual([]);

    const result = await publishWorktree(
      adapter,
      "project",
      directory,
      branch,
      { headline: "Fix test case", createBranch: true },
      signal,
      guard,
    );

    expect(writes).toEqual([
      [
        "/repos/example/project/git/refs",
        { ref: `refs/heads/${branch}`, sha: head },
      ],
      [
        "/graphql",
        expect.objectContaining({
          variables: {
            input: {
              branch: {
                repositoryNameWithOwner: "example/project",
                branchName: branch,
              },
              expectedHeadOid: head,
              message: { headline: "Fix test case" },
              fileChanges: {
                additions: [{ path: "changes.bin", contents: "AP8D" }],
                deletions: [],
              },
            },
          },
        }),
      ],
    ]);
    expect(result).toEqual({ branch, parent: head, oid, url });
  }));

test("refuses other branches, protected branches, stale heads and revoked grants before writing", () =>
  withStagedChange(async (directory, head) => {
    const signal = AbortSignal.timeout(10_000);

    for (const [options, requested, failure] of [
      [{}, "main", "protected by the fleet"],
      [{}, "fix/another", "exact publication branch"],
      [{ protectedBranch: true }, branch, "classic branch protection"],
      [
        { rules: ["pull_request"], exists: false },
        branch,
        "separate publication route",
      ],
      [{ remoteHead: oid }, branch, "differs from the remote branch"],
    ] as const) {
      const { adapter, writes } = fixture(head, options);

      await expect(
        publishWorktree(
          adapter,
          "project",
          directory,
          requested,
          { headline: "Fix test case" },
          signal,
          () => {},
        ),
      ).rejects.toThrow(failure);
      expect(writes).toEqual([]);
    }

    const { adapter, writes } = fixture(head);

    await expect(
      publishWorktree(
        adapter,
        "project",
        directory,
        branch,
        { headline: "Fix test case" },
        signal,
        () => {
          throw new Error("Grant revoked");
        },
      ),
    ).rejects.toThrow("Grant revoked");
    expect(writes).toEqual([]);
  }));

test("does not confirm publication without a GitHub signature", () =>
  withStagedChange(async (directory, head) => {
    const { adapter, writes } = fixture(head, { signed: false });

    await expect(
      publishWorktree(
        adapter,
        "project",
        directory,
        branch,
        { headline: "Fix test case" },
        AbortSignal.timeout(10_000),
        () => {},
      ),
    ).rejects.toThrow("publication unconfirmed");
    expect(writes).toHaveLength(1);
  }));

test("rechecks the staged snapshot after acquiring the write token", () =>
  withStagedChange(async (directory, head) => {
    const { adapter, writes } = fixture(head, {
      rules: ["copilot_code_review"],
      protectedBranch: true,
      classicProtection: false,
      async duringMint() {
        const git = Bun.spawnSync([
          "/usr/bin/git",
          "-C",
          directory,
          "add",
          "changes.bin",
        ]);

        expect(git.exitCode).toBe(0);
      },
    });

    await expect(
      publishWorktree(
        adapter,
        "project",
        directory,
        branch,
        { headline: "Fix test case" },
        AbortSignal.timeout(10_000),
        () => {},
      ),
    ).rejects.toThrow("staged changes changed");
    expect(writes).toEqual([]);
  }));
