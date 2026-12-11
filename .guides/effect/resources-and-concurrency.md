# Resources and concurrency

## 1. Whatever opens, a scope closes

SQLite handles, the instance lock, sockets, HTTP servers, child processes and
timers are acquired with `Effect.acquireRelease` inside the layer that owns
them. `Layer.effect` provides the scope; the release runs when the layer
closes, in reverse acquisition order, after failure or interruption too.

```ts
import { Database } from "bun:sqlite";
import { Context, Effect, Layer } from "effect";

export class CronDatabase extends Context.Service<CronDatabase, Database>()(
  "stargate/automation/CronDatabase",
) {
  static readonly layerAt = (path: string) =>
    Layer.effect(
      CronDatabase,
      Effect.acquireRelease(
        Effect.sync(() => new Database(path, { strict: true })),
        (db) =>
          Effect.sync(() => {
            db.close();
          }),
      ),
    );
}
```

Use `Effect.addFinalizer` for cleanup without an acquired value. Low-level
`Scope.make` and `Scope.close` are a last resort for hosts that accept one
cleanup callback (`resourceScope` in `src/lib/effect.ts`).

## 2. Background loops are scoped fibers

A layer that starts a loop, listener or watch forks it into its own scope
with `Effect.forkScoped` and returns; layer construction must finish. Never
`Effect.forkDetach` or `Effect.runFork` service work: detached fibers outlive
shutdown and skip finalizers. Do not expose public `start()` methods.

Replace hand-written polling (`while (!signal.aborted) { ...; await delay }`)
with `Effect.repeat(Schedule.spaced(...))`. Catch and log per iteration so one
failed pass does not end the loop, unless a failed poll must stop the worker,
as `Gateway.work` requires.

```ts
import { Effect, Layer, Schedule, Schema } from "effect";

class DecisionCheckFailed extends Schema.TaggedError<DecisionCheckFailed>()(
  "DecisionCheckFailed",
  {},
) {}

declare const pollDecisions: Effect.Effect<void, DecisionCheckFailed>;

export const DecisionPoller = Layer.effectDiscard(
  pollDecisions.pipe(
    Effect.catch(() => Effect.logWarning("Decision check unavailable")),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.forkScoped,
  ),
);
```

## 3. One fiber per key: `FiberMap`

`Gateway.work` keeps one turn or catch-up per conversation in a `FiberMap`.
A `FiberMap` tracks one **current** fiber per key. Use
`FiberMap.run(map, key, effect, { onlyIfMissing: true })` for "start unless
running". Without `onlyIfMissing`, `run` starts the new fiber and then
signals the old one to stop without waiting for it, so both can run for a
moment. That is acceptable only when overlap is harmless. A superseded
preview that still writes needs a stale-write guard, or an awaited handoff
(`FiberMap.remove`, then `run`) that one owner performs or that a per-key
lock serialises: two concurrent callers can both await the same old fiber
and then both start replacements. Never replace a durable turn this way. Closing
the scope interrupts every entry.

Use `FiberSet` for unkeyed tracked work and for SDK callback bridges
(`FiberSet.makeRuntimePromise`).

## 4. The SQLite queue is the source of truth

Persist an accepted request before the transport ACK. An in-memory `Queue`,
`PubSub` or `Deferred` may wake a worker or hand off a reply, but it is never
the only copy of an accepted request. Keep Stargate's own durable queue and
delivery cursor; do not swap them for Effect workflow or cluster modules.

`Queue.bounded(n)` gives back-pressure; shut queues down in a finalizer.
`Deferred` is a one-shot reply owned by Effect.

## 5. Bounded concurrency, locks and deadlines

- `Effect.forEach(items, f, { concurrency: n, discard: true })`, not
  `Effect.all(items.map(f))`.
- A sequential `for` with `yield*` is right only when order matters.
- `Semaphore.make(1)` for a per-resource critical section, owned by the
  service, never module-level.
- `Effect.timeout` adds `TimeoutError`; `Effect.timeoutOrElse` supplies a
  fallback.

## 6. Time comes from the clock

Inside Effect code use `Effect.sleep`, `Schedule`, `Clock.currentTimeMillis`
and `DateTime.now`, not `setTimeout`, `setInterval`, `Date.now()` or
`new Date()`. `TestClock` can then drive time in tests.

`Schedule.cron` exists, but Stargate's cron behaviour (time zones, DST,
seconds) is defined by `croner`. Do not replace `croner` without a parity
test.

## 7. Cancellation

- Effect owns cancellation inside Effect code. Do not create an
  `AbortController` in Effect code; take the signal from `Effect.tryPromise`,
  `abortable` or `Effect.abortSignal`.
- A Promise caller cancels Effect work with `run*(effect, { signal })`.
  Finalizers run before the Promise rejects.
- Interruption is not failure. A supervisor that catches causes must check
  `Cause.hasInterruptsOnly` first.
