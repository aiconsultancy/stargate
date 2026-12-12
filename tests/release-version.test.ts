import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  bumpFor,
  nextVersion,
  releaseFlagNotes,
  releaseNotes,
} from "../scripts/release-version";

test("conventional commit subjects select the bump", () => {
  expect(bumpFor("feat: add text mentions (#43)")).toBe("minor");
  expect(bumpFor("feat(slack): add pairing")).toBe("minor");
  expect(bumpFor("fix: keep cursor")).toBe("patch");
  expect(bumpFor("perf: cache lookups")).toBe("patch");
  expect(bumpFor("revert: undo x")).toBe("patch");
  expect(bumpFor('Revert "fix: y (#3)"')).toBe("patch");
  expect(bumpFor('Revert "docs: z (#4)"')).toBe("patch");
  expect(bumpFor('Revert "feat: x (#2)" (#5)')).toBe("minor");
  expect(bumpFor('Revert "feat!: drop x"')).toBe("major");
  expect(bumpFor("chore(deps-dev): bump @biomejs/biome")).toBe("none");
  expect(
    bumpFor(
      "chore(deps): bump the actions group across 1 directory with 2 updates",
    ),
  ).toBe("patch");
  expect(bumpFor("chore(deps): bump effect")).toBe("patch");
  expect(bumpFor("chore: tidy")).toBe("none");
  expect(bumpFor("docs: explain releases")).toBe("none");
  expect(bumpFor("test: stabilise timing")).toBe("none");
  expect(bumpFor("refactor: split module")).toBe("none");
  expect(bumpFor("Merge branch main")).toBe("none");
  expect(bumpFor("feat!: drop module backends")).toBe("major");
  expect(bumpFor("refactor(api)!: rename")).toBe("major");
  expect(bumpFor("fix: x\n\nBREAKING CHANGE: config moved")).toBe("major");
  expect(bumpFor("fix: mention BREAKING CHANGE: in prose")).toBe("patch");
});

test("the first public release is v0.20.3; later releases follow the largest bump", () => {
  expect(nextVersion(undefined, ["fix: a"])).toBe("0.20.3");
  expect(nextVersion("v0.1.0", ["fix: a", "chore: b"])).toBe("0.1.1");
  expect(nextVersion("v0.1.4", ["fix: a", "feat: b"])).toBe("0.2.0");
  // Before 1.0.0, a breaking change bumps the minor version.
  expect(nextVersion("v0.2.3", ["feat!: c"])).toBe("0.3.0");
  expect(nextVersion("v1.2.3", ["feat!: c"])).toBe("2.0.0");
  expect(nextVersion("v1.2.3", ["docs: d"])).toBeUndefined();
  expect(nextVersion("v1.2.3", ["docs: d", "test: e"], true)).toBe("1.2.4");
  expect(nextVersion("v1.2.3", [], true)).toBeUndefined();
  expect(nextVersion("v1.2.3", ["docs: d", "feat: f"], true)).toBe("1.3.0");
  expect(() => nextVersion("latest", ["fix: a"])).toThrow();
});

test("release notes list commit subjects", () => {
  expect(releaseNotes(["feat: a (#2)\n\nbody", "fix: b (#1)"])).toBe(
    "- feat: a (#2)\n- fix: b (#1)",
  );
});

test("release flag notes require explicit new flags, defaults and default-on decisions", () => {
  const flags =
    "- New flags: `feature.example`, default off.\n- Default changes: none.\n- Enabled by default: none.";

  expect(
    releaseFlagNotes(
      `# Changelog\n\n## Unreleased\n\n### Feature flags\n\n${flags}\n\n### Changes\n- A change\n\n## 0.38.1\nOld notes`,
    ),
  ).toBe(flags);
  expect(() =>
    releaseFlagNotes("## Unreleased\n- Missing flag decision"),
  ).toThrow();
  expect(() =>
    releaseFlagNotes(
      `## Unreleased\n### Feature flags\n${flags.replace("- Enabled by default: none.", "")}`,
    ),
  ).toThrow();
  expect(releaseNotes(["fix: a"], flags)).toContain(
    `## Feature flags\n\n${flags}`,
  );
});

// Checks catch a malformed flag section when it merges, not when a release runs.
test("the changelog's Unreleased feature flags pass the release check", async () => {
  const changelog = await Bun.file(
    join(import.meta.dir, "..", "CHANGELOG.md"),
  ).text();

  expect(() => releaseFlagNotes(changelog)).not.toThrow();
});
