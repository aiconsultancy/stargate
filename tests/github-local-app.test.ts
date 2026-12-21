import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trustedRemoteAuthors } from "../scripts/github-local-app";

const fixtureUser = process.env["STARGATE_TEST_APP_USER"];

test("trusted remote authors decode strictly and never name a local officer", () => {
  const local = ["fixture-app[bot]", "fixture-peer[bot]"];

  const valid = [
    { app: "remote-captain", botUserId: 4242 },
    { app: "other-remote", botUserId: 7 },
  ];

  expect(trustedRemoteAuthors(valid, local)).toEqual(valid);
  expect(trustedRemoteAuthors([], local)).toEqual([]);

  const invalid: unknown[] = [
    null,
    { app: "remote-captain", botUserId: 4242 },
    [{ app: "remote-captain" }],
    [{ botUserId: 4242 }],
    [{ app: "remote-captain", botUserId: "4242" }],
    [{ app: "remote-captain", botUserId: 0 }],
    [{ app: "remote-captain", botUserId: -1 }],
    [{ app: "remote-captain", botUserId: 1.5 }],
    [{ app: "remote-captain", botUserId: Number.MAX_SAFE_INTEGER + 2 }],
    [{ app: "remote-captain[bot]", botUserId: 4242 }],
    [{ app: "Remote-Captain", botUserId: 4242 }],
    [{ app: "", botUserId: 4242 }],
    [{ app: "remote-captain", botUserId: 4242, repository: "example/other" }],
    [valid[0], { app: "remote-captain", botUserId: 5 }],
    [valid[0], { app: "third-remote", botUserId: 4242 }],
    [{ app: "fixture-peer", botUserId: 4242 }],
    Array.from({ length: 21 }, (_, index) => ({
      app: `remote-${index}`,
      botUserId: index + 1,
    })),
  ];

  for (const value of invalid) {
    expect(() => trustedRemoteAuthors(value, local)).toThrow(
      "Invalid trusted remote author configuration.",
    );
  }
});

test.skipIf(
  process.platform !== "linux" || process.getuid?.() !== 0 || !fixtureUser,
)(
  "the local App reads protected custody and mints only the configured repository scope",
  async () => {
    const user = fixtureUser ?? "";
    const uid = Number((await Bun.$`id -u ${user}`.quiet()).text());
    const gid = Number((await Bun.$`id -g ${user}`.quiet()).text());
    const root = mkdtempSync("/opt/stargate-app-test-");
    const registry = join(root, "registry.json");
    const badRegistry = join(root, "replaceable.json");
    const home = join(root, "officer");
    const files = join(home, ".config", "subspace");
    const privateKey = join(files, "github-app.pem");
    const metadata = join(files, "github-app.json");
    const runner = join(root, "runner.ts");

    const module = fileURLToPath(
      new URL("../scripts/github-local-app.ts", import.meta.url),
    );

    try {
      chmodSync(root, 0o755);
      mkdirSync(files, { recursive: true, mode: 0o755 });
      chownSync(home, uid, gid);
      const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
      writeFileSync(
        privateKey,
        keys.privateKey.export({ type: "pkcs8", format: "pem" }),
        { mode: 0o600 },
      );
      writeFileSync(
        metadata,
        JSON.stringify({ clientId: "fixture-client", installationId: 17 }),
        { mode: 0o600 },
      );
      chownSync(privateKey, uid, gid);
      chownSync(metadata, uid, gid);

      const configuration = JSON.stringify({
        [user]: {
          home,
          login: "fixture-app[bot]",
          role: "rear_admiral",
          contents: "read",
          directPublication: false,
          protectedBranches: ["main"],
          repos: {
            project: {
              owner: "example",
              name: "project",
              mergeTarget: {
                checkout: join(home, "workspace"),
                base: "integration",
              },
              trustedRemoteAuthors: [
                { app: "remote-captain", botUserId: 4242 },
              ],
            },
          },
        },
      });

      writeFileSync(registry, configuration, { mode: 0o644 });
      writeFileSync(badRegistry, configuration, { mode: 0o644 });
      chmodSync(badRegistry, 0o666);
      writeFileSync(
        runner,
        `
import { createAdapter } from ${JSON.stringify(module)};
import { strict as assert } from "node:assert";
const validRegistry = ${JSON.stringify(registry)};
process.env.STARGATE_GITHUB_APP_CONFIG = ${JSON.stringify(badRegistry)};
await assert.rejects(createAdapter("project"), /custody file/);
process.env.STARGATE_GITHUB_APP_CONFIG = validRegistry;
await assert.rejects(createAdapter("unassigned"), /assigned GitHub project/);
const requests = [];
globalThis.fetch = async (target, config) => {
  const endpoint = new URL(target);
  assert.equal(endpoint.origin, "https://api.github.com");
  assert.equal(config.redirect, "error");
  assert.ok(new Headers(config.headers).get("authorization")?.startsWith("Bearer "));
  requests.push(endpoint.pathname);
  if (endpoint.pathname === "/app/installations/17/access_tokens") {
    assert.deepEqual(JSON.parse(config.body), { permissions: { metadata: "read", contents: "read" }, repositories: ["project"] });
    return Response.json({ token: "fixture-read-token" });
  }
  assert.equal(endpoint.pathname, "/repos/example/project");
  return Response.json({ full_name: "example/project" });
};
const adapter = await createAdapter("project");
assert.equal(adapter.policy.squashBase, "integration");
assert.deepEqual(adapter.policy.trustedRemoteAuthors, { project: [{ app: "remote-captain", botUserId: 4242 }] });
assert.equal(Object.hasOwn(adapter.policy.captains, "remote-captain"), false);
assert.equal(adapter.policy.squashCheckout, ${JSON.stringify(join(home, "workspace"))});
await assert.rejects(adapter.json("project", "merge", "/repos/example/project/pulls/1/merge"), /restricted by the installed policy/);
await assert.rejects(adapter.json("project", "publish", "/graphql"), /delegated to crew/);
await assert.rejects(adapter.json("project", "check", "/repos/example/project/../other"), /repository/);
assert.equal(requests.length, 0);
assert.deepEqual(await adapter.json("project", "check", "/repos/example/project"), { full_name: "example/project" });
assert.deepEqual(requests, ["/app/installations/17/access_tokens", "/repos/example/project"]);
`,
      );

      const child = Bun.spawn(
        [
          "/usr/sbin/runuser",
          "-u",
          user,
          "--",
          process.execPath,
          "--config=/dev/null",
          "--no-env-file",
          "--no-install",
          runner,
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );

      const [status, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);

      expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
