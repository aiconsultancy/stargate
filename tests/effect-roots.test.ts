import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

/**
 * Every `Effect.run*` or `runAbortable` call starts a root fiber with no
 * services, log annotations or parent. The Effect services migration removes
 * them (`docs/effect-services-migration.md`). This exact inventory makes every
 * change visible in review: lower or delete an entry when a root goes. A
 * higher count needs a named host bridge, never a new root inside Effect code
 * (`.guides/effect/promise-boundaries.md`).
 */
const roots: Record<string, number> = {
  "plugins/opencode/crew/plugin.ts": 1,
  "src/app/notification-shutdown.ts": 1,
  "src/app/reload-transaction.ts": 4,
  "src/app/runtime.ts": 1,
  "src/coordination/crew/execution/native-wait.ts": 1,
  "src/coordination/crew/workspace/git-state.ts": 1,
  "src/gateway/gateway.ts": 2,
  "src/notifications/ingest/http.ts": 1,
  "src/notifications/ingest/notifications.ts": 3,
  "src/observability/dashboard/api/v1/git.ts": 2,
  "src/observability/dashboard/api/v1/projection.ts": 1,
};

const call = /\bEffect\.run[A-Za-z]*\(|\brunAbortable\(/g;

test("Effect root fibers match the shrinking inventory", async () => {
  const found: Record<string, number> = {};

  for (const directory of ["src", "plugins"]) {
    for await (const path of new Bun.Glob(`${directory}/**/*.ts`).scan({
      cwd: root,
    })) {
      if (path === "src/lib/effect.ts") {
        continue;
      }

      const count = (await readFile(join(root, path), "utf8")).match(
        call,
      )?.length;

      if (count) {
        found[path] = count;
      }
    }
  }

  expect(found).toEqual(roots);
});
