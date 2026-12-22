import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { Option, Schema } from "effect";

const snapshotBytes = 16 * 1024;
const collectionLimit = 64;
const utf8 = new TextDecoder("utf-8", { fatal: true });

const hostLike = /^(?:[0-9]+|localhost)$/i;
const address = /^[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){2,7}$/i;

// Display aliases may use colon-delimited segments.
// Dots can denote hostnames, and no dotted alias has been vetted for display.
const name = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]*(?::[a-z0-9_-]+)*$/i),
  Schema.makeFilter(
    (value) =>
      !address.test(value) &&
      !value.split(":").some((part) => hostLike.test(part)),
  ),
);

const digest = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
);

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const time = Schema.NullOr(count);

const boundedList = <S extends Schema.Constraint>(item: S) =>
  Schema.Array(item).check(Schema.isMaxLength(collectionLimit));

const revision = Schema.NullOr(digest);

const component = Schema.Struct({
  running: revision,
  desired: revision,
  proposed: revision,
  drift: Schema.Literals(["none", "drift", "unknown"]),
});

const run = {
  id: count,
  key: digest,
  state: Schema.Literals([
    "queued",
    "quiescing",
    "capturing",
    "applying",
    "migrating",
    "verifying",
    "resuming",
    "done",
    "recovering",
    "restored",
    "failed",
    "deferred",
    "held",
    "superseded",
  ]),
};

const display = Schema.Struct({
  version: Schema.Literal(1),
  at: count,
  error: Schema.NullOr(
    Schema.Literals(["snapshot-unavailable", "snapshot-invalid"]),
  ),
  fleet: Schema.NullOr(name),
  components: Schema.Record(Schema.String, component).check(
    Schema.isMaxProperties(collectionLimit),
    Schema.isPropertyNames(name),
  ),
  health: Schema.Struct({
    state: Schema.Literals(["ok", "failing", "stale", "unknown"]),
    at: time,
    ok: Schema.NullOr(Schema.Boolean),
    failing: boundedList(name),
  }),
  activeRun: Schema.NullOr(Schema.Struct({ ...run, since: time })),
  lastRun: Schema.NullOr(
    Schema.Struct({
      ...run,
      at: time,
      failure: Schema.NullOr(
        Schema.Literals(["config", "health", "migration", "apply", "outside"]),
      ),
    }),
  ),
  recent: boundedList(Schema.Struct({ ...run, at: time })),
  releaseHolds: boundedList(
    Schema.Struct({
      targetDigest: digest,
      failures: count,
      nextAllowed: count,
    }),
  ),
  window: Schema.Struct({ open: Schema.NullOr(Schema.Boolean), next: time }),
  paused: Schema.NullOr(
    Schema.Struct({ by: Schema.Literals(["control", "window"]), until: time }),
  ),
  pendingDecisions: boundedList(name),
  rollout: Schema.NullOr(
    Schema.Struct({
      key: digest,
      state: Schema.Literals([
        "planned",
        "canary",
        "canary-verify",
        "shared",
        "compat",
        "rolling",
        "done",
        "halted",
        "deferred",
        "superseded",
        "abandoned",
      ]),
      wave: count,
      role: Schema.Literals(["coordinator", "member"]),
      targets: boundedList(
        Schema.Struct({
          target: name,
          state: Schema.Literals([
            "pending",
            "started",
            "healthy",
            "failed",
            "held",
            "skipped",
          ]),
        }),
      ),
    }),
  ),
  nextUpdate: Schema.NullOr(
    Schema.Struct({
      plan: count,
      state: Schema.Literals([
        "queued",
        "preparing",
        "waiting",
        "deciding",
        "blocked",
        "failed",
        "ready",
        "superseded",
        "abandoned",
      ]),
    }),
  ),
  reports: Schema.NullOr(Schema.Struct({ queued: count, uncertain: count })),
  redacted: count,
  truncated: Schema.Boolean,
}).check(
  Schema.makeFilter(({ health, at, error }) => {
    switch (health.state) {
      case "ok":
        return (
          error === null &&
          health.ok === true &&
          health.at !== null &&
          health.at <= at &&
          health.failing.length === 0
        );
      case "failing":
        return health.ok === false;
      case "unknown":
      case "stale":
        return health.ok === null;
    }
  }),
);

const invalid = { version: 1, error: "snapshot-invalid" } as const;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(display));

/** Only the full display snapshot has `at` (epoch seconds), even on error. */
export type V1Engineer = typeof display.Type | typeof invalid;

export type EngineerReader = () => Uint8Array | null;

/** The installer owns the parent of this dedicated setgid directory.
 * The Engineer replaces a short local file atomically. Never read a link,
 * special file or more than one bounded display document. */
export async function statusFile(
  directory: string,
): Promise<Uint8Array | null> {
  try {
    const parent = await lstat(directory);

    if (!parent.isDirectory() || (parent.mode & 0o7777) !== 0o2750) {
      throw new Error("Invalid Engineer status directory");
    }

    const fd = await open(
      join(directory, "status.json"),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );

    try {
      const file = await fd.stat();

      if (
        !file.isFile() ||
        file.nlink > 1 ||
        file.uid !== parent.uid ||
        file.gid !== parent.gid ||
        (file.mode & 0o7777) !== 0o640 ||
        file.size > snapshotBytes
      ) {
        throw new Error("Invalid Engineer status file");
      }

      const bytes = new Uint8Array(file.size + 1);

      if ((await fd.read(bytes, 0, bytes.length, 0)).bytesRead !== file.size) {
        throw new Error("Incomplete Engineer status");
      }

      return bytes.subarray(0, file.size);
    } finally {
      await fd.close();
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

const healthLifetime = 30 * 60;

/** A single read at a time, independent of request and event deadlines.
 * Null until the first sample. Discard failed reads and stop with the listener. */
export function installedEngineer(
  signal: AbortSignal,
  load = () => statusFile("/var/lib/subspace-fleet/engineer-status"),
): EngineerReader {
  let latest: Uint8Array | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function sample() {
    try {
      latest = await load();
    } catch {
      latest = new Uint8Array(0);
    }

    if (!signal.aborted) {
      timer = setTimeout(() => void sample(), 5000);
    }
  }

  if (!signal.aborted) {
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
      },
      { once: true },
    );
    void sample();
  }

  return () => latest;
}

function ageHealth(doc: typeof display.Type, now: number): V1Engineer {
  if (doc.health.state !== "ok") {
    return doc;
  }

  const at = doc.health.at;

  if (at === null || doc.at > now) {
    return invalid;
  }

  return now - at > healthLifetime
    ? { ...doc, health: { ...doc.health, state: "stale", ok: null } }
    : doc;
}

export function readEngineer(
  reader: EngineerReader,
  now?: number,
): V1Engineer | null {
  try {
    const bytes = reader();

    if (bytes === null) {
      return null;
    }

    if (bytes.byteLength <= snapshotBytes) {
      return Option.match(decode(utf8.decode(bytes)), {
        onNone: () => invalid,
        onSome: (doc) => ageHealth(doc, now ?? Math.floor(Date.now() / 1000)),
      });
    }
  } catch {
    // Neither reader exceptions nor decoder errors are display data.
  }

  return invalid;
}
