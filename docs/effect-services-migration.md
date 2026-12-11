# Effect services migration

Stargate moves from hand-wired Promise code to idiomatic Effect 4: services
and layers for dependencies and lifetimes, typed errors, Effect configuration
and logging. Behaviour, configuration, SQLite schemas, wire formats and Slack
scopes stay unchanged in every batch. This migration does not upgrade Effect;
it stays pinned to the OpenCode SDK's version.

How to write the code is in `.guides/effect/README.md`. This document owns the
direction, the order and the rules for each batch.

## Direction

This supersedes the "Do not add service layers, queues or registries" rule in
[the architecture review](architecture-review.md#what-stays-promise-based).
That rule kept the first lifecycle adoption small; it is not the end state.

The end state:

- `src/main.ts` launches one application layer. Signals interrupt it, and
  scopes close in reverse order: intake closes first, then workers drain,
  then backends, stores and the instance lock close.
- Every capability with a lifetime, another implementation or a test double
  is a `Context.Service` owned by its slice. Only `src/app` composes layers
  across slices.
- Effect code has one context. New `Effect.run*` roots exist only at the
  entry point, in `src/lib/effect.ts` and at named host bridges.
- Failures that Effect code handles are `Schema.TaggedError` values.
- Effect code reads settings through provided configuration and `Config`, and
  logs through `Effect.log*` into the existing pino root.

What stays Promise-based:

- The `AgentBackend` contract for trusted modules, including
  `TranscriptUnavailable`'s constructor and `instanceof` behaviour. Backends
  are lifted into services at one place; the contract does not change.
- The OpenCode plugin host API.
- Pure functions, schema transforms and single synchronous SQLite
  transactions. A store becomes a service by being owned by a layer, not by
  wrapping each transaction in an Effect.
- `Gateway.process` and `ActivityDelivery` until every batch below is done.
  Their conversion needs its own design note (O1 and O2 in the architecture
  review).

## Batch rules

- One batch is one pull request, under the normal Git rules. Do not stack
  batches; each leaves `main` working.
- Behaviour does not change. Existing tests pass unchanged; a batch may add
  tests or replace test-only option fields with test layers.
- `tests/runtime.test.ts` shutdown-order tests and `tests/effect.test.ts`
  interruption tests must pass unchanged in every batch.
- New files join their slice in `tests/architecture-policy.json`. Refresh the
  architecture baseline in the same PR when counts or edges change.
- Name any change to the crew plugin closure in the PR; it requires a full
  OpenCode restart at release. Closure batches are grouped late.
- Run the review checklist in `.guides/effect/anti-patterns.md` on the final
  diff, in addition to the required quality review.

## Batches

1. **Guides and direction.** `.guides/effect/`, this document, the superseded
   review rule, `AGENTS.md` pointers and `mise run effect-source`.
2. **One Effect context for gateway workers.** `Gateway.supervision()` exposes
   the supervising Effect, so the runtime and the reload transaction run it in
   their scope instead of an Effect → Promise → Effect round trip through
   `runAbortable`. `Gateway.work(signal)` stays as the Promise boundary for
   tests. A test inventory of `Effect.run*` and `runAbortable` call sites
   outside `src/lib/effect.ts` may only shrink.
3. **Composition root.** `start` in `src/app/runtime.ts` becomes a launched
   layer under a core `Runtime.makeRunMain`. The shutdown signal, the root
   logger and the configuration reload become services. `serve` keeps its
   current signature as a wrapper so runtime tests do not change. The reload
   transaction in `src/app/reload-transaction.ts` becomes Effect code and
   drops its roots. Acceptance: the launcher disables `runMain` error
   reporting and keeps the fixed diagnostics in `src/main.ts`; a drained
   shutdown exits 0 and `RuntimeStopped` exits 1, tested at the CLI
   boundary; shutdown order is unchanged.
4. **Runtime dependencies as services.** The test-only fields of
   `RuntimeDependencies` become services with production layers: the Slack
   connector, the backend factory (wrapping the Promise factory in
   `src/backends/factory.ts`), the IRC ship factory, and connection timing as
   a `Context.Reference` with today's defaults. Tests provide test layers.
5. **Instance resources as scoped layers.** The instance lock, the gateway
   store (`src/gateway/store.ts`), the cron store, the maintenance drain and
   Subspace agents are acquired by layers. Layer dependencies encode today's
   order; the store depends on the lock.
6. **Notification ingestion.** `src/notifications/ingest/notifications.ts`
   already declares a `Notifications` service; provide it as a layer, give
   the HTTP intake the service instead of the constructor, replace the
   mutable `NotificationShutdown` holder, and remove the lint override for
   `src/app/runtime.ts`. The roots in `src/app/notification-shutdown.ts`,
   `src/notifications/ingest/http.ts` and the ingestion core go with them.
   Keep the referenced hard-exit timer and the rule that an unresolved
   shutdown keeps ownership.
7. **Logging.** Install the pino-backed Effect logger at the root; annotate
   Effect code by bot and conversation. Promise classes keep their pino
   `Logger` until converted.
8. **Workers.** Transports, quota watches, fleet automation, fleet results and
   the outbox become layers that fork their own workers. A `Workers` service
   preserves today's rule that any worker failure after startup stops the
   process with `RuntimeStopped` and exit code 1. Workers wait on an explicit
   readiness barrier until every bot has connected, and intake closes in its
   own phase before any worker drains; release order alone cannot express
   both. The startup-failure and two-bot drain tests in
   `tests/runtime.test.ts` pass unchanged.
9. **Nightly maintenance.** The `Dependencies` bag in
   `src/automation/maintenance/nightly/context.ts` (runner, clock, connect,
   environment, UUID) becomes services, with `TestClock` and configuration
   providers in tests. The nightly CLI is its own root.
10. **Backends as services.** One service per backend registration wraps the
    Promise `AgentBackend` through `abortable` and maps known errors to tagged
    errors. Per-registration resources use a scoped loop or `LayerMap`.
11. **Typed errors by slice.** Where Effect code now handles failures from
    IRC, Teams, fleet, cron or the gateway, replace `Error` subclasses and
    `instanceof` checks with tagged errors. Public contract errors stay.
12. **Configuration and secrets.** Provide the decoded configuration as
    services; move `process.env` reads outside the crew closure to `Config`;
    keep the companion `.env` seeding until no reader needs it. Each converted
    read keeps its exact accepted values, blank handling and precedence.
13. **Crew plugin closure.** Crew engine, Pi harness and plugin wiring, as one
    planned group for a single OpenCode restart. The process-wide Pi harness
    pool stays shared across plugin locations. `STARGATE_CREW_EXCLUSIVE_INPUT`
    keeps its exact `"1"` check and stays below the explicit option.
14. **Tooling ratchets.** Lint or architecture checks for new `Effect.run*`
    roots, module-level mutable state in converted slices, platform globals in
    Effect code and returning an `Effect` from a `bun:test` test.

## Baseline

Measured at `1a7a8b2`, for comparing progress:

| Measure                                                     | Count |
| ----------------------------------------------------------- | ----- |
| `Context.Service` declarations                              | 1     |
| Layers constructed                                          | 0     |
| `Effect.run*` and `runAbortable` call sites outside the lib | 18    |
| `Error` subclasses                                          | 68    |
| `Schema.TaggedError` and `Data.TaggedError` declarations    | 6     |
| `process.env` references                                    | 48    |
| `setTimeout` and `setInterval` calls                        | 44    |
| Constructor or parameter `Logger` types                     | 48    |
| `new AbortController` calls                                 | 82    |
