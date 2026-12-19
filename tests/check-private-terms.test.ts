import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  addedLines,
  compileTerms,
  parseOptions,
} from "../scripts/check-private-terms";

/** Invented terms only: the real lists are private. */
const terms = "# invented\nzorblat\n\n\\bquux\\b\n[a-z.]+@corp\\.example\n";
const script = join(import.meta.dir, "..", "scripts", "check-private-terms.ts");

const workflow = join(
  import.meta.dir,
  "..",
  ".github",
  "workflows",
  "private-terms.yml",
);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

type Repo = {
  readonly root: string;
  readonly env: Record<string, string>;
  git: (...args: string[]) => string;
  commit: (
    message: string,
    files: Record<string, string | Uint8Array>,
    env?: Record<string, string>,
  ) => string;
  write: (files: Record<string, string | Uint8Array>) => void;
  check: (
    args: string[],
    env?: Record<string, string | undefined>,
    stdin?: string,
  ) => { code: number | null; output: string };
};

function repo(): Repo {
  const root = mkdtempSync(join(tmpdir(), "stargate-private-terms-"));

  roots.push(root);

  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    HOME: join(root, ".git", "home"),
    XDG_CONFIG_HOME: join(root, ".git", "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Ada",
    GIT_AUTHOR_EMAIL: "ada@users.example",
    GIT_COMMITTER_NAME: "Ada",
    GIT_COMMITTER_EMAIL: "ada@users.example",
    STARGATE_PRIVATE_TERMS: terms,
  };

  const git = (...args: string[]) => gitIn(root, env, args);

  const write = (files: Record<string, string | Uint8Array>) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }

    git("add", "--all");
  };

  const commit = (
    message: string,
    files: Record<string, string | Uint8Array>,
    extra: Record<string, string> = {},
  ) => {
    write(files);
    gitIn(root, { ...env, ...extra }, [
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      message,
    ]);

    return git("rev-parse", "HEAD");
  };

  const check = (
    args: string[],
    extra: Record<string, string | undefined> = {},
    stdin = "",
  ) => {
    const merged = Object.fromEntries(
      Object.entries({ ...env, ...extra }).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );

    const run = Bun.spawnSync([process.execPath, script, ...args], {
      cwd: root,
      env: merged,
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });

    return {
      code: run.exitCode,
      output: run.stdout.toString() + run.stderr.toString(),
    };
  };

  git("init", "--quiet", "--initial-branch=main");
  git("config", "core.hooksPath", "/dev/null");
  git("config", "commit.gpgSign", "false");
  commit("first", { "README.md": "hello\n" });

  return { root, env, git, commit, write, check };
}

function gitIn(root: string, env: Record<string, string>, args: string[]) {
  const run = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  if (run.exitCode !== 0) {
    throw new Error(run.stderr.toString());
  }

  return run.stdout.toString().trim();
}

function found(output: string) {
  return output.split("\n").filter((line) => line.startsWith("private term "));
}

test("private terms: a clean range passes", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");
  const head = r.commit("add notes", { "notes.txt": "quuxes and a zorb\n" });

  expect(r.check(["--range", base, head])).toEqual({ code: 0, output: "" });
});

test("private terms: an added line is found by place and term number only", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");

  const head = r.commit("add notes", {
    "notes.txt": "one\ntwo Zorblat\nthree\n",
  });

  const { code, output } = r.check(["--range", base, head]);

  expect(code).toBe(1);
  expect(found(output)).toEqual([
    `private term 1: commit ${head.slice(0, 9)}: notes.txt:2`,
  ]);
  expect(output).toContain("1 finding(s)");
  expect(output.toLowerCase()).not.toContain("orblat");
});

test("private terms: a term removed by a later commit is still found, old lines are not read", () => {
  const r = repo();

  const base = r.commit("before the check", {
    "old/kept.txt": "zorblat\nkeep\n",
  });

  const added = r.commit("add", {
    "notes.txt": "quux\n",
    "old/kept.txt": "zorblat\nkept\n",
  });

  const head = r.commit("remove", { "notes.txt": "fine\n" });
  const { code, output } = r.check(["--range", base, head]);

  expect(code).toBe(1);
  expect(found(output)).toEqual([
    `private term 2: commit ${added.slice(0, 9)}: notes.txt:1`,
  ]);
});

test("private terms: the message, author, committer and added path are read", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");

  const head = r.commit(
    "fix\n\nCo-authored-by: B <b.b@corp.example>",
    { "zorblat/a.txt": "a\n" },
    { GIT_AUTHOR_EMAIL: "ada@corp.example", GIT_COMMITTER_NAME: "quux" },
  );

  const short = head.slice(0, 9);
  const { code, output } = r.check(["--range", base, head]);

  expect(code).toBe(1);
  expect(found(output).sort()).toEqual(
    [
      `private term 3: commit ${short}: the author's address`,
      `private term 2: commit ${short}: the committer's name`,
      `private term 3: commit ${short}: the message: line 3`,
      `private term 1: commit ${short}: the path zorblat/a.txt`,
    ].sort(),
  );
});

test("private terms: the extended list is read too and its terms are numbered apart", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");
  const head = r.commit("add", { "notes.txt": "zorblat\nblorp\n" });
  const short = head.slice(0, 9);

  const extended = {
    STARGATE_PRIVATE_TERMS_EXTENDED: "# invented too\nblorp\nzorblat\n",
  };

  const { code, output } = r.check(["--range", base, head], extended);

  expect(code).toBe(1);
  expect(found(output)).toEqual([
    `private term 1: commit ${short}: notes.txt:1`,
    `private term E2: commit ${short}: notes.txt:1`,
    `private term E1: commit ${short}: notes.txt:2`,
  ]);

  const hidden = r.check(["--range", base, head, "--no-places"], extended);

  expect(hidden.code).toBe(1);
  expect(hidden.output).toStartWith(
    "private terms: 3 finding(s). This log does not say where.",
  );

  for (const text of ["notes.txt", short, "private term "]) {
    expect(hidden.output).not.toContain(text);
  }
});

test("private terms: each list comes from its own variable, its file or the shared default file", () => {
  const r = repo();

  r.write({ "notes.txt": "blorp\nzorblat\n" });
  expect(r.check(["--staged"], { STARGATE_PRIVATE_TERMS: "" }).code).toBe(0);

  const named = join(r.root, ".git", "extended");

  writeFileSync(named, "blorp\n");
  expect(
    found(
      r.check(["--staged"], { STARGATE_PRIVATE_TERMS_EXTENDED_FILE: named })
        .output,
    ),
  ).toEqual(["private term E1: notes.txt:1", "private term 1: notes.txt:2"]);

  mkdirSync(join(r.env["HOME"] ?? "", ".config"), { recursive: true });
  writeFileSync(
    join(r.env["HOME"] ?? "", ".config", "subspace-private-terms-extended"),
    "blorp\n",
  );
  writeFileSync(
    join(r.env["HOME"] ?? "", ".config", "subspace-private-terms"),
    "zorblat\n",
  );
  expect(
    found(r.check(["--staged"], { STARGATE_PRIVATE_TERMS: undefined }).output),
  ).toEqual(["private term E1: notes.txt:1", "private term 1: notes.txt:2"]);
  // Setting one list's variable leaves the other list's file in use.
  expect(
    found(r.check(["--staged"], { STARGATE_PRIVATE_TERMS: "fine\n" }).output),
  ).toEqual(["private term E1: notes.txt:1"]);
  expect(
    r.check(["--staged"], {
      STARGATE_PRIVATE_TERMS: "",
      STARGATE_PRIVATE_TERMS_EXTENDED: "",
    }).code,
  ).toBe(0);
});

test("private terms: either list is enough for --require-terms, and both empty is an error", () => {
  const r = repo();

  r.write({ "notes.txt": "blorp\n" });
  expect(
    r.check(["--staged", "--require-terms"], {
      STARGATE_PRIVATE_TERMS: "",
      STARGATE_PRIVATE_TERMS_EXTENDED: "blorp\n",
    }).code,
  ).toBe(1);

  const empty = {
    STARGATE_PRIVATE_TERMS: "# nothing\n\n",
    STARGATE_PRIVATE_TERMS_EXTENDED: "",
  };

  expect(r.check(["--staged"], empty)).toEqual({
    code: 0,
    output: "private terms: no list configured, nothing checked\n",
  });
  expect(r.check(["--staged", "--require-terms"], empty)).toEqual({
    code: 2,
    output: "private terms: no list of terms is configured\n",
  });
});

test("private terms: an invalid term is reported by number without its text", () => {
  const r = repo();

  expect(
    r.check(["--staged"], { STARGATE_PRIVATE_TERMS: "fine\n(zorb\n" }),
  ).toEqual({
    code: 2,
    output: "private terms: term 2 is not a valid regular expression\n",
  });
  expect(
    r.check(["--staged"], {
      STARGATE_PRIVATE_TERMS_EXTENDED: "# x\nfine\n(zorb\n",
    }),
  ).toEqual({
    code: 2,
    output: "private terms: term E2 is not a valid regular expression\n",
  });
  expect(() => compileTerms("[blat", "E")).toThrow(
    "term E1 is not a valid regular expression",
  );
});

test("private terms: a list is split into terms as Python splits it", () => {
  const split = compileTerms("one\rtwo\r\nthree\ffour\u2028five\n# six");

  expect(split.map((term) => term.number)).toEqual(["1", "2", "3", "4", "5"]);

  for (const line of ["a\rb", "a\u2028b"]) {
    expect(compileTerms("a.b")[0]?.pattern.test(line)).toBe(true);
  }

  expect(compileTerms("jos\u00e9")[0]?.pattern.test("JOS\u00c9 said")).toBe(
    true,
  );
});

test("private terms: a term Python and JavaScript would match differently is an error", () => {
  for (const term of [
    "\\w+son",
    "a\\W",
    "\\d+",
    "x\\D",
    "foo\\B",
    "\\bjos\u00e9\\b",
  ]) {
    expect(() => compileTerms(`fine\n${term}`)).toThrow(
      "term 2 would match differently in Python and JavaScript",
    );
  }

  for (const term of ["^x\\Z", "\\Ax", "(?P<n>x)"]) {
    expect(() => compileTerms(term)).toThrow(
      "term 1 is not a valid regular expression",
    );
  }

  expect(
    compileTerms("\\bzorb\\b\n\\\\w\n(?<![a-z])quux").map(
      (term) => term.number,
    ),
  ).toEqual(["1", "2", "3"]);
});

test("private terms: a term anchored to a whole name or address matches it", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");

  const head = r.commit(
    "add",
    { "a.txt": "a\n" },
    { GIT_AUTHOR_NAME: "Zed", GIT_COMMITTER_EMAIL: "z@z.example" },
  );

  const anchored = { STARGATE_PRIVATE_TERMS: "^zed$\n^z@z\\.example$\n" };

  expect(found(r.check(["--range", base, head], anchored).output)).toEqual([
    `private term 1: commit ${head.slice(0, 9)}: the author's name`,
    `private term 2: commit ${head.slice(0, 9)}: the committer's address`,
  ]);

  r.write({ "b.txt": "b\n" });
  expect(
    found(
      r.check(["--staged"], {
        ...anchored,
        GIT_AUTHOR_NAME: "Zed",
        GIT_COMMITTER_EMAIL: "z@z.example",
      }).output,
    ),
  ).toEqual([
    "private term 1: your git author name",
    "private term 2: your git committer e-mail address",
  ]);
});

test("private terms: a rename is read as an added path", () => {
  const r = repo();
  const base = r.commit("add", { "plain.txt": "one\ntwo\n" });

  r.git("mv", "plain.txt", "quux.txt");

  const head = r.commit("rename", {});

  expect(found(r.check(["--range", base, head]).output)).toEqual([
    `private term 2: commit ${head.slice(0, 9)}: the path quux.txt`,
  ]);
});

test("private terms: text after a separator other than a line feed is read", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");

  const head = r.commit("add", {
    "notes.txt": "one\ntwo\fzorblat\nthree\u2028quux\rmore\nfour\n",
  });

  expect(found(r.check(["--range", base, head]).output)).toEqual([
    `private term 1: commit ${head.slice(0, 9)}: notes.txt:2`,
    `private term 2: commit ${head.slice(0, 9)}: notes.txt:3`,
  ]);
  expect(
    r.check(
      ["--text", "text"],
      { STARGATE_PRIVATE_TERMS: "^zorblat$\n" },
      "a\r\nzorblat\r\n",
    ).code,
  ).toBe(1);
});

test("private terms: a push with no base reads the pushed branch's whole history", () => {
  const r = repo();

  r.git("checkout", "--quiet", "-b", "side");

  const side = r.commit("add", { "notes.txt": "zorblat\n" });
  const fixed = r.commit("remove", { "notes.txt": "fine\n" });

  r.git("checkout", "--quiet", "main");
  r.git("update-ref", "refs/remotes/origin/side", fixed);
  expect(
    found(r.check(["--push"], { PRE_COMMIT_TO_REF: fixed }).output),
  ).toEqual([`private term 1: commit ${side.slice(0, 9)}: notes.txt:1`]);
});

test("private terms: a run by hand reads what no remote has", () => {
  const r = repo();

  r.git("update-ref", "refs/remotes/origin/main", r.git("rev-parse", "HEAD"));
  expect(r.check(["--push"]).code).toBe(0);

  const head = r.commit("add", { "notes.txt": "zorblat\n" });

  expect(found(r.check(["--push"]).output)).toEqual([
    `private term 1: commit ${head.slice(0, 9)}: notes.txt:1`,
  ]);
  r.git("update-ref", "refs/remotes/origin/main", head);
  expect(r.check(["--push"]).code).toBe(0);
});

test("private terms: the hooks run on every commit and push", () => {
  const hooks = readFileSync(join(import.meta.dir, "..", "prek.toml"), "utf8");

  for (const [mode, stage] of [
    ["--staged", undefined],
    ["--push", 'stages = ["pre-push"]'],
  ] as const) {
    const entry = `entry = "mise exec -- bun scripts/check-private-terms.ts ${mode}"`;

    const hook = hooks
      .split("[[repos.hooks]]")
      .find((block) => block.includes(entry));

    expect(hook).toBeDefined();
    expect(hook).toContain("always_run = true");
    expect(hook).toContain("pass_filenames = false");

    if (stage) {
      expect(hook).toContain(stage);
    } else {
      expect(hook).not.toContain("stages =");
    }
  }
});

test("private terms: text on standard input is read line by line", () => {
  const r = repo();

  const { code, output } = r.check(
    ["--text", "the pull request"],
    {},
    "branch\nTitle\n\nSee quux.\r\n",
  );

  expect(code).toBe(1);
  expect(found(output)).toEqual(["private term 2: the pull request: line 4"]);
  expect(r.check(["--text", "the pull request"], {}, "Title\n").code).toBe(0);
});

test("private terms: staged changes and the identity are read", () => {
  const r = repo();

  r.write({
    "notes.txt": "fine\nquux\n",
    "zorblat.bin": new Uint8Array([0, 1]),
  });

  const { code, output } = r.check(["--staged"], {
    GIT_AUTHOR_EMAIL: "ada@corp.example",
  });

  expect(code).toBe(1);
  expect(found(output).sort()).toEqual(
    [
      "private term 1: the path zorblat.bin",
      "private term 2: notes.txt:2",
      "private term 3: your git author e-mail address",
    ].sort(),
  );
});

test("private terms: a push reads the pushed commits and the branch name", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");
  const head = r.commit("add", { "notes.txt": "zorblat\n" });

  const { code, output } = r.check(["--push"], {
    PRE_COMMIT_FROM_REF: base,
    PRE_COMMIT_TO_REF: head,
    PRE_COMMIT_REMOTE_BRANCH: "refs/heads/fix/quux",
  });

  expect(code).toBe(1);
  expect(found(output)).toEqual([
    `private term 1: commit ${head.slice(0, 9)}: notes.txt:1`,
    "private term 2: the name of the branch",
  ]);
  expect(
    r.check(["--push"], { PRE_COMMIT_FROM_REF: head, PRE_COMMIT_TO_REF: head })
      .code,
  ).toBe(0);
});

test("private terms: a merge is read for what it brings in", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");

  r.git("checkout", "--quiet", "-b", "side");

  const side = r.commit("side", { "side.txt": "quux\n" });

  r.git("checkout", "--quiet", "main");

  const moved = r.commit("main moves", { "main.txt": "zorblat\n" });

  r.git("config", "log.diffMerges", "dense-combined");
  r.git("merge", "--quiet", "--no-ff", "-m", "merge side", "side");

  const merge = r.git("rev-parse", "HEAD");
  const { code, output } = r.check(["--range", base, merge]);

  expect(code).toBe(1);
  expect(found(output).sort()).toEqual(
    [
      `private term 2: commit ${side.slice(0, 9)}: side.txt:1`,
      `private term 1: commit ${moved.slice(0, 9)}: main.txt:1`,
      `private term 2: commit ${merge.slice(0, 9)}: side.txt:1`,
    ].sort(),
  );
});

test("private terms: binary content is not read", () => {
  const r = repo();
  const base = r.git("rev-parse", "HEAD");

  const head = r.commit("add image", {
    "image.bin": new Uint8Array([0, 1, 32, 122, 111, 114, 98, 108, 97, 116, 0]),
  });

  expect(r.check(["--range", base, head]).code).toBe(0);
});

test("private terms: a commit git cannot read is an error, not a pass", () => {
  const r = repo();
  const missing = "0".repeat(40);
  const shown = r.check(["--range", "HEAD", missing]);

  expect(shown.code).toBe(2);
  expect(shown.output).toStartWith(
    "private terms: git failed, the check is incomplete: fatal:",
  );
  expect(r.check(["--range", "HEAD", missing, "--no-places"])).toEqual({
    code: 2,
    output: "private terms: git failed, the check is incomplete\n",
  });
});

test("private terms: an added line that looks like a file header is read as text", () => {
  const diff = [
    "diff --git a/notes.txt b/notes.txt",
    "--- a/notes.txt",
    "+++ b/notes.txt",
    "@@ -1,0 +1,2 @@",
    "++++ b/elsewhere",
    "+zorblat",
    "diff --git a/gone.txt b/gone.txt",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-zorblat",
  ].join("\n");

  expect(addedLines(diff)).toEqual([
    { path: "notes.txt", line: 1, text: "+++ b/elsewhere" },
    { path: "notes.txt", line: 2, text: "zorblat" },
  ]);
});

test("private terms: exactly one mode is required", () => {
  expect(parseOptions([])).toBeUndefined();
  expect(parseOptions(["--staged", "--push"])).toBeUndefined();
  expect(parseOptions(["--range", "a"])).toBeUndefined();
  expect(parseOptions(["--text"])).toBeUndefined();
  expect(parseOptions(["--range", "a", "b", "--no-places"])).toEqual({
    mode: { kind: "range", base: "a", head: "b" },
    requireTerms: false,
    noPlaces: true,
  });
});

test("private terms: the workflow never runs the pull request's code", () => {
  const text = readFileSync(workflow, "utf8");

  for (const line of [
    "  pull_request_target:\n",
    "permissions: {}\n",
    "      contents: read\n",
    "          persist-credentials: false\n",
    '--range "$BASE_SHA" "$HEAD_SHA"\n',
  ]) {
    expect(text).toContain(line);
  }

  const steps = text.split("\n    steps:\n")[1] ?? "";
  const runs = steps.split("scripts/check-private-terms.ts").length - 1;

  expect(runs).toBe(2);
  // Every run of the script has the flags and both lists.
  expect(steps.split("--require-terms --no-places").length - 1).toBe(runs);
  expect(
    steps.split("STARGATE_PRIVATE_TERMS: ${{ secrets.PRIVATE_TERMS }}\n")
      .length - 1,
  ).toBe(runs);
  expect(
    steps.split(
      "STARGATE_PRIVATE_TERMS_EXTENDED: ${{ secrets.PRIVATE_TERMS_EXTENDED }}\n",
    ).length - 1,
  ).toBe(runs);

  // The base branch's script; the pull request only as fetched objects, and
  // Its title, description and branch name from the event file, never `env`.
  for (const forbidden of [
    "write",
    "continue-on-error",
    " ref:",
    "git checkout",
    "git switch",
    "git merge",
    "pull_request.title",
    "pull_request.body",
    "pull_request.head.ref",
    "pull_request.head.label",
  ]) {
    expect(steps).not.toContain(forbidden);
  }

  expect(steps).toContain(
    `jq --raw-output '.pull_request | .head.ref, .title, .body // ""' "$GITHUB_EVENT_PATH" |`,
  );

  for (const line of steps.split("\n")) {
    if (line.includes("${{") && !line.includes("!cancelled()")) {
      expect(line).toMatch(/^ {10}[A-Z_]+: \$\{\{ [a-zA-Z_.]+ \}\}$/);
    }
  }
});
