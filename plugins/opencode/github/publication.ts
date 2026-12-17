import { Schema } from "effect";
import {
  type GitHubAdapter,
  GitHubRefused,
  check,
  featureBranch,
  field,
  githubRepository,
  graphqlOk,
  list,
  sha,
  text,
} from "./wire";
import { createCrewAdapter } from "./local-app";

import { CrewError } from "../../../src/coordination/crew/execution/state";
import { spawnGit } from "../../../src/coordination/crew/workspace/git-runner";
import {
  resolveCrewPublication,
  type CrewPublicationCaller,
  type CrewProjects,
} from "../../../src/coordination/crew/workspace/projects";

export const signedCommitInput = Schema.Struct({
  headline: Schema.String.check(
    Schema.isMinCodePoints(1),
    Schema.isMaxCodePoints(240),
  ),
  body: Schema.optionalKey(Schema.String.check(Schema.isMaxCodePoints(65_536))),
  createBranch: Schema.optionalKey(Schema.Boolean),
});

type CommitInput = typeof signedCommitInput.Type;

const commitMutation =
  "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid url signature{isValid wasSignedByGitHub}}}}";

const compatibleRules = new Set([
  "branch_name_pattern",
  "commit_author_email_pattern",
  "commit_message_pattern",
  "committer_email_pattern",
  "copilot_code_review",
  "deletion",
  "non_fast_forward",
  "required_linear_history",
  "required_signatures",
]);

const gitEnvironment = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

const argsForDiff = (head: string) => [
  "diff",
  "--cached",
  "--raw",
  "-z",
  "--no-renames",
  "--no-ext-diff",
  "--ignore-submodules=none",
  "--abbrev=40",
  head,
  "--",
];

export async function publishWorktree(
  adapter: GitHubAdapter,
  repository: string,
  worktree: string,
  branch: string,
  input: CommitInput,
  signal: AbortSignal,
  verifyTurn: () => void | Promise<void>,
) {
  featureBranch(branch, adapter.policy.protectedBranches);

  const fullName = githubRepository(adapter.policy, repository);
  const root = `/repos/${fullName}`;
  const ref = `refs/heads/${branch}`;

  async function git(args: string[], limit = 64_000) {
    signal.throwIfAborted();

    const result = await spawnGit(
      worktree,
      ["-c", "core.fsmonitor=false", ...args],
      gitEnvironment,
      { limit, signal },
    );

    check(
      result.code === 0 && !result.truncated,
      "Unable to read the bounded staged changes in the assigned worktree.",
    );

    return result.bytes;
  }

  const line = async (args: string[]) =>
    (await git(args)).toString("utf8").trim();

  check(
    (await line(["symbolic-ref", "HEAD"])) === ref,
    "Check out the exact publication branch granted by your captain.",
  );
  const head = sha(await line(["rev-parse", "--verify", "HEAD"]));
  const diff = await git(argsForDiff(head));

  const entries = new TextDecoder("utf-8", { fatal: true })
    .decode(diff)
    .split("\0");

  entries.pop();

  check(
    entries.length > 0 && entries.length % 2 === 0,
    "Stage the changes to publish in the assigned worktree.",
  );

  const additions: { path: string; contents: string }[] = [];
  const deletions: { path: string }[] = [];
  let remaining = 8 * 1024 * 1024;

  for (let index = 0; index < entries.length; index += 2) {
    const path = text(entries[index + 1]);

    const change =
      /^:([0-7]{6}) ([0-7]{6}) [a-f0-9]{40} ([a-f0-9]{40}) ([AMD])$/.exec(
        text(entries[index]),
      );

    check(
      change,
      "Signed publication supports staged additions, changes and deletions of regular files.",
    );
    const [, oldMode, mode, blob, operation] = change;

    check(
      (operation === "D" && oldMode === "100644") ||
        (mode === "100644" && (oldMode === "000000" || oldMode === mode)),
      "Signed publication cannot change executable files, modes, links or submodules.",
    );

    if (operation === "D") {
      deletions.push({ path });
    } else {
      const bytes = await git(["cat-file", "blob", sha(blob)], remaining);
      remaining -= bytes.length;
      additions.push({ path, contents: bytes.toString("base64") });
    }
  }

  const metadata = await adapter.json(repository, "check", root);
  check(
    text(field(metadata, "full_name")).toLowerCase() ===
      fullName.toLowerCase() &&
      text(field(metadata, "default_branch")) !== branch,
    "The publication target must be an assigned, non-default branch.",
  );

  const encoded = encodeURIComponent(branch);

  const rules = list(
    await adapter.json(
      repository,
      "check",
      `${root}/rules/branches/${encoded}`,
    ),
  );

  check(
    rules.every((rule) => compatibleRules.has(text(field(rule, "type")))),
    "Branch rules require a separate publication route.",
  );

  const endpoint = `${root}/branches/${encoded}`;

  let remote = await adapter.json(repository, "check", endpoint, {
    allowMissing: true,
  });

  const unchanged = async () => {
    await verifyTurn();
    check(
      (await line(["symbolic-ref", "HEAD"])) === ref &&
        (await line(["rev-parse", "--verify", "HEAD"])) === head &&
        (await git(argsForDiff(head))).equals(diff),
      "The checked out branch or staged changes changed during preparation.",
    );
  };

  if (remote === null) {
    check(
      input.createBranch,
      "Branch is missing. Confirm its creation explicitly.",
    );

    const created = await adapter.json(
      repository,
      "publish",
      `${root}/git/refs`,
      {
        beforeWrite: unchanged,
        body: { ref, sha: head },
      },
    );

    check(
      field(created, "ref") === ref && field(created, "object", "sha") === head,
      "Branch creation unconfirmed. Inspect remote state before retrying.",
    );
    remote = await adapter.json(repository, "check", endpoint);
  }

  const protectedBranch = field(remote, "protected");

  check(
    field(remote, "name") === branch &&
      (protectedBranch === false ||
        (protectedBranch === true &&
          rules.length > 0 &&
          field(remote, "protection", "enabled") === false)),
    "Select a feature branch without classic branch protection.",
  );
  check(
    field(remote, "commit", "sha") === head,
    "Local HEAD differs from the remote branch. Reconcile and check the staged changes before publishing.",
  );

  const result = await adapter.json(repository, "publish", "/graphql", {
    beforeWrite: unchanged,
    body: {
      query: commitMutation,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: fullName, branchName: branch },
          expectedHeadOid: head,
          message: {
            headline: input.headline,
            ...(input.body !== undefined && { body: input.body }),
          },
          fileChanges: { additions, deletions },
        },
      },
    },
  });

  const commit = field(result, "data", "createCommitOnBranch", "commit");
  check(
    graphqlOk(result) &&
      field(commit, "signature", "isValid") === true &&
      field(commit, "signature", "wasSignedByGitHub") === true,
    "Signed publication unconfirmed. Inspect remote state before retrying.",
  );

  return {
    branch,
    parent: head,
    oid: sha(field(commit, "oid")),
    url: text(field(commit, "url")),
  };
}

export async function publishCrewCommit(
  projects: CrewProjects,
  raw: unknown,
  caller: CrewPublicationCaller,
) {
  const { project, worktree, branch, guard, verifyTurn } =
    await resolveCrewPublication(projects, caller);

  try {
    const { adapter, repository } = await createCrewAdapter(
      project,
      caller.signal,
      guard,
    );

    const input = Schema.decodeUnknownSync(signedCommitInput)(raw);

    const receipt = await publishWorktree(
      adapter,
      repository,
      worktree,
      branch,
      input,
      caller.signal,
      verifyTurn,
    );

    return receipt;
  } catch (error) {
    if (error instanceof GitHubRefused) {
      throw new CrewError(error.message);
    }

    throw error;
  }
}
