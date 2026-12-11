/**
 * Fail when a change holds a private term.
 *
 * The terms are regular expressions, one per line, matched without regard to
 * case. They are private themselves, so they never live in this repository.
 * There are two lists, read alike and kept apart by different people.
 * Locally the first comes from `STARGATE_PRIVATE_TERMS` (the list itself),
 * `STARGATE_PRIVATE_TERMS_FILE`, or `~/.config/subspace-private-terms`, and
 * the extended list from `STARGATE_PRIVATE_TERMS_EXTENDED`,
 * `STARGATE_PRIVATE_TERMS_EXTENDED_FILE`, or
 * `~/.config/subspace-private-terms-extended`: the same files as Subspace's
 * check, so one copy serves both repositories. In GitHub Actions they come
 * from the `PRIVATE_TERMS` and `PRIVATE_TERMS_EXTENDED` secrets. Blank lines
 * and lines that start with `#` are ignored. Without a term in either list
 * the check passes and says so, unless `--require-terms` is given.
 *
 * The lists are shared with Subspace's Python check, so a term should mean
 * the same in Python's `re` and in JavaScript. Here a term is a JavaScript
 * expression with the `i`, `s` and `u` flags, matched against one line at a
 * time, and a list is split into lines as Python's `str.splitlines` splits
 * it. A term that JavaScript cannot compile is an error: one using `\A` or
 * `\Z`, for example, or an escape that only Python allows, such as `\#`. So
 * is a term using `\w`, `\W`, `\d`, `\D` or `\B`, or `\b` with a non-ASCII
 * character, because Python counts every Unicode letter and digit for them
 * and JavaScript only ASCII ones. Rarer differences remain, where JavaScript
 * matches less: `\s` does not match the control characters 1C to 1F or 85,
 * `\b` beside a character such as `@` treats a non-ASCII letter next to it as
 * a non-word character, and the `i` flag does not fold the Turkish dotted
 * and dotless i to `i`.
 *
 * A finding names the place and the number of the term, never the text that
 * matched. The first list's terms count from 1 and the extended list's from
 * E1, so a number says which list holds it. `--no-places` prints only how
 * many there are and no detail of an error, for a log that anyone can read.
 *
 *     bun scripts/check-private-terms.ts --staged            what `git commit` would record
 *     bun scripts/check-private-terms.ts --push              the commits a push would send
 *     bun scripts/check-private-terms.ts --range BASE HEAD   the commits in BASE..HEAD
 *     bun scripts/check-private-terms.ts --text LABEL        text on standard input
 *
 * Only added lines, the paths of added files, commit messages, and author and
 * committer names and addresses are read. The content of a file that Git
 * treats as binary is not, nor is the message of an annotated tag.
 *
 * The push hook checks only the first branch with new commits when several
 * are pushed at once, and runs for no branch whose commits the remote already
 * has, so that branch's name is not read. The pull request check reads both,
 * after they are on GitHub.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Term = { readonly number: string; readonly pattern: RegExp };

type Finding = { readonly term: string; readonly place: string };

type Mode =
  | { readonly kind: "staged" }
  | { readonly kind: "push" }
  | { readonly kind: "range"; readonly base: string; readonly head: string }
  | { readonly kind: "text"; readonly label: string };

type Options = {
  readonly mode: Mode;
  readonly requireTerms: boolean;
  readonly noPlaces: boolean;
};

/** Each list: its numbers' prefix, its own variable, its file's variable and its default file. */
const lists = [
  {
    prefix: "",
    variable: "STARGATE_PRIVATE_TERMS",
    fileVariable: "STARGATE_PRIVATE_TERMS_FILE",
    file: ".config/subspace-private-terms",
  },
  {
    prefix: "E",
    variable: "STARGATE_PRIVATE_TERMS_EXTENDED",
    fileVariable: "STARGATE_PRIVATE_TERMS_EXTENDED_FILE",
    file: ".config/subspace-private-terms-extended",
  },
] as const;

const diffOptions = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-renames",
];

const lineOptions = [...diffOptions, "--unified=0"];

/** A rename counts as an added file, because renames are not paired. */
const pathOptions = [...diffOptions, "--name-only", "-z", "--diff-filter=A"];
const hunkHeader = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const usage =
  "usage: check-private-terms.ts (--staged | --push | --range BASE HEAD | --text LABEL) [--require-terms] [--no-places]";

/** The line breaks of Python's `str.splitlines`; a carriage return and line feed together count as one. */
const listLineBreaks = [
  "\n",
  "\r",
  "\v",
  "\f",
  "\u001C",
  "\u001D",
  "\u001E",
  "\u0085",
  "\u2028",
  "\u2029",
];

class TermsError extends Error {}

class GitError extends Error {}

function listText(list: (typeof lists)[number]): string {
  const env = process.env;
  const text = env[list.variable];

  if (text !== undefined) {
    return text;
  }

  // An empty file variable counts as unset, as an empty list variable does not.
  const named = env[list.fileVariable] ?? "";
  const file = named === "" ? join(homedir(), list.file) : named;

  return existsSync(file) && statSync(file).isFile()
    ? readFileSync(file, "utf8")
    : "";
}

/** A list's lines, split as Python's `str.splitlines` splits them. */
function listLines(text: string): string[] {
  let unified = text.replaceAll("\r\n", "\n");

  for (const separator of listLineBreaks) {
    unified = unified.replaceAll(separator, "\n");
  }

  return unified.split("\n");
}

/** Whether a term matches the same text in Python and JavaScript; see the top of this file. */
function readsAlike(term: string): boolean {
  const ascii = /^[\0-\u007f]*$/u.test(term);

  return [...term.matchAll(/\\(.)/gsu)].every(
    ([, escaped = ""]) =>
      !"wWdDB".includes(escaped) && (ascii || escaped !== "b"),
  );
}

export function compileTerms(text: string, prefix = ""): Term[] {
  const terms: Term[] = [];

  for (const raw of listLines(text)) {
    const line = raw.trim();

    if (!line || line.startsWith("#")) {
      continue;
    }

    const number = `${prefix}${terms.length + 1}`;
    let pattern: RegExp;

    try {
      pattern = new RegExp(line, "isu");
    } catch {
      // Neither the expression nor the error's text, which can quote it: it is private.
      throw new TermsError(`term ${number} is not a valid regular expression`);
    }

    if (!readsAlike(line)) {
      throw new TermsError(
        `term ${number} would match differently in Python and JavaScript`,
      );
    }

    terms.push({ number, pattern });
  }

  return terms;
}

function allTerms(): Term[] {
  return lists.flatMap((list) => compileTerms(listText(list), list.prefix));
}

/** Git ends a line with a line feed, or a carriage return and one; other separators stay inside it. */
function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function matches(terms: readonly Term[], text: string): string[] {
  return terms.flatMap((term) =>
    term.pattern.test(text) ? [term.number] : [],
  );
}

/** Each added line of a unified diff with no context, with its path and line number. */
export function addedLines(diff: string) {
  const added: { path: string; line: number; text: string }[] = [];
  let path: string | undefined;
  let number = 0;
  let removedLeft = 0;
  let addedLeft = 0;

  for (const line of splitLines(diff)) {
    if (removedLeft > 0 && line.startsWith("-")) {
      removedLeft -= 1;
    } else if (addedLeft > 0 && line.startsWith("+")) {
      addedLeft -= 1;
      added.push({ path: path ?? "", line: number, text: line.slice(1) });
      number += 1;
    } else if (line.startsWith("+++ ")) {
      const name = line.slice(4).replace(/^"|"$/g, "");

      path = name === "/dev/null" ? undefined : name.replace(/^b\//, "");
    } else {
      const hunk = hunkHeader.exec(line);

      if (hunk) {
        removedLeft = Number(hunk[1] ?? 1);
        number = Number(hunk[2]);
        addedLeft = path === undefined ? 0 : Number(hunk[3] ?? 1);
      }
    }
  }

  return added;
}

function* diffFindings(
  terms: readonly Term[],
  paths: string,
  diff: string,
  where = "",
): Generator<Finding> {
  for (const path of paths.split("\0").filter(Boolean)) {
    for (const term of matches(terms, path)) {
      yield { term, place: `${where}the path ${path}` };
    }
  }

  for (const { path, line, text } of addedLines(diff)) {
    for (const term of matches(terms, text)) {
      yield { term, place: `${where}${path}:${line}` };
    }
  }
}

function* textFindings(
  terms: readonly Term[],
  label: string,
  text: string,
): Generator<Finding> {
  for (const [index, line] of splitLines(text).entries()) {
    for (const term of matches(terms, line)) {
      yield { term, place: `${label}: line ${index + 1}` };
    }
  }
}

function git(...args: string[]): string {
  const run = Bun.spawnSync(["git", "-c", "core.quotePath=false", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });

  if (run.exitCode !== 0) {
    throw new GitError(run.stderr.toString().trim());
  }

  return run.stdout.toString();
}

/** The name and address of a Git identity, "Name <address> time zone". */
function identParts(ident: string): [string, string][] {
  const end = ident.lastIndexOf(">");
  const start = ident.lastIndexOf(" <", end);

  return start === -1
    ? [["name", ident]]
    : [
        ["name", ident.slice(0, start)],
        ["e-mail address", ident.slice(start + 2, end)],
      ];
}

function* stagedFindings(terms: readonly Term[]): Generator<Finding> {
  yield* diffFindings(
    terms,
    git("diff", "--cached", ...pathOptions),
    git("diff", "--cached", ...lineOptions),
  );

  for (const [variable, role] of [
    ["GIT_AUTHOR_IDENT", "author"],
    ["GIT_COMMITTER_IDENT", "committer"],
  ] as const) {
    for (const [field, value] of identParts(git("var", variable))) {
      for (const term of matches(terms, value)) {
        yield { term, place: `your git ${role} ${field}` };
      }
    }
  }
}

function* commitFindings(
  terms: readonly Term[],
  commit: string,
): Generator<Finding> {
  const short = commit.slice(0, 9);

  const fields = git(
    "show",
    "--no-patch",
    "--format=%an%x00%ae%x00%cn%x00%ce%x00%B",
    commit,
  ).split("\0");

  const labels = [
    "author's name",
    "author's address",
    "committer's name",
    "committer's address",
  ];

  for (const [index, label] of labels.entries()) {
    for (const term of matches(terms, fields[index] ?? "")) {
      yield { term, place: `commit ${short}: the ${label}` };
    }
  }

  yield* textFindings(terms, `commit ${short}: the message`, fields[4] ?? "");

  // Against the first parent, so a merge is read for what it brings in.
  const show = ["show", "--format=", "--diff-merges=first-parent"];

  yield* diffFindings(
    terms,
    git(...show, ...pathOptions, commit),
    git(...show, ...lineOptions, commit),
    `commit ${short}: `,
  );
}

function* rangeFindings(
  terms: readonly Term[],
  commits: readonly string[],
): Generator<Finding> {
  for (const commit of commits) {
    yield* commitFindings(terms, commit);
  }
}

function revisions(...args: string[]): string[] {
  return git("rev-list", "--reverse", ...args)
    .split(/\s+/)
    .filter(Boolean);
}

function* pushFindings(terms: readonly Term[]): Generator<Finding> {
  const env = process.env;
  const before = env["PRE_COMMIT_FROM_REF"];
  const tip = env["PRE_COMMIT_TO_REF"];
  let commits: string[];

  if (before && tip) {
    commits = revisions(`${before}..${tip}`);
  } else if (tip) {
    // Prek found no commit of this history on the remote: all of it is new there.
    commits = revisions(tip);
  } else {
    // A run by hand: what no remote has yet.
    commits = revisions("HEAD", "--not", "--remotes");
  }

  yield* rangeFindings(terms, commits);

  const branch = (env["PRE_COMMIT_REMOTE_BRANCH"] ?? "").replace(
    /^refs\/heads\//,
    "",
  );

  for (const term of matches(terms, branch)) {
    yield { term, place: "the name of the branch" };
  }
}

function findings(terms: readonly Term[], mode: Mode): Iterable<Finding> {
  switch (mode.kind) {
    case "staged": {
      return stagedFindings(terms);
    }

    case "push": {
      return pushFindings(terms);
    }

    case "range": {
      return rangeFindings(terms, revisions(`${mode.base}..${mode.head}`));
    }

    case "text": {
      return textFindings(terms, mode.label, readFileSync(0, "utf8"));
    }
  }
}

/** The options, or undefined when they do not name exactly one mode. */
export function parseOptions(args: readonly string[]): Options | undefined {
  let mode: Mode | undefined;
  let requireTerms = false;
  let noPlaces = false;
  let modes = 0;

  for (let index = 0; index < args.length; index += 1) {
    const [arg, first, second] = args.slice(index, index + 3);

    if (arg === "--require-terms") {
      requireTerms = true;
    } else if (arg === "--no-places") {
      noPlaces = true;
    } else if (arg === "--staged" || arg === "--push") {
      mode = { kind: arg === "--staged" ? "staged" : "push" };
      modes += 1;
    } else if (
      arg === "--range" &&
      first !== undefined &&
      second !== undefined
    ) {
      mode = { kind: "range", base: first, head: second };
      modes += 1;
      index += 2;
    } else if (arg === "--text" && first !== undefined) {
      mode = { kind: "text", label: first };
      modes += 1;
      index += 1;
    } else {
      return undefined;
    }
  }

  return mode && modes === 1 ? { mode, requireTerms, noPlaces } : undefined;
}

function report(found: readonly Finding[], places: boolean): void {
  if (places) {
    for (const { term, place } of found) {
      console.error(`private term ${term}: ${place}`);
    }
  }

  const advice = places
    ? "Remove them, and rewrite the commits that hold them, before this is pushed or merged."
    : "This log does not say where. Someone who holds the lists can run " +
      "scripts/check-private-terms.ts to find them.";

  console.error(`private terms: ${found.length} finding(s). ${advice}`);
}

/** Runs the check and returns the exit status: 0 clean, 1 findings, 2 an error. */
function run(args: readonly string[]): number {
  const options = parseOptions(args);

  if (!options) {
    console.error(usage);

    return 2;
  }

  let terms: Term[];

  try {
    terms = allTerms();
  } catch (error) {
    if (error instanceof TermsError) {
      console.error(`private terms: ${error.message}`);

      return 2;
    }

    throw error;
  }

  if (terms.length === 0) {
    if (options.requireTerms) {
      console.error("private terms: no list of terms is configured");

      return 2;
    }

    console.log("private terms: no list configured, nothing checked");

    return 0;
  }

  const unique = new Map<string, Finding>();

  try {
    for (const finding of findings(terms, options.mode)) {
      unique.set(`${finding.term}\0${finding.place}`, finding);
    }
  } catch (error) {
    if (error instanceof GitError) {
      const detail = options.noPlaces ? "" : `: ${error.message}`;

      console.error(
        `private terms: git failed, the check is incomplete${detail}`,
      );

      return 2;
    }

    throw error;
  }

  if (unique.size > 0) {
    report([...unique.values()], !options.noPlaces);

    return 1;
  }

  return 0;
}

if (import.meta.main) {
  process.exit(run(process.argv.slice(2)));
}
