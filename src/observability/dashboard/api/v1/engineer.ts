import { Option, Schema } from "effect";

const snapshotBytes = 16 * 1024;
const collectionLimit = 64;
const utf8 = new TextDecoder("utf-8", { fatal: true });

const hostLike = /^(?:[0-9]+|localhost)$/i;
const address = /^[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){2,7}$/i;

// Fixture aliases may use colon-delimited segments.
// Dots can denote hostnames, and no dotted alias has been vetted for fixtures.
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
});

const invalid = { version: 1, error: "snapshot-invalid" } as const;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(display));

/** Only the full display snapshot has `at` (epoch seconds), even on error. */
export type V1Engineer = typeof display.Type | typeof invalid;

export type EngineerFixtureReader = () => Uint8Array | null;

/** Only called with an explicitly injected synthetic fixture reader. */
export function readEngineerFixture(
  reader: EngineerFixtureReader,
): V1Engineer | null {
  try {
    const bytes = reader();

    if (bytes === null) {
      return null;
    }

    if (bytes.byteLength <= snapshotBytes) {
      return Option.getOrElse(decode(utf8.decode(bytes)), () => invalid);
    }
  } catch {
    // Neither reader exceptions nor decoder errors are display data.
  }

  return invalid;
}
