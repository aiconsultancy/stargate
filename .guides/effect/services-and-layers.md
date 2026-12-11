# Services and layers

A service is a capability other code depends on: a store, a transport client,
a backend, a clock, the current conversation. A layer builds it, owns its
resources and declares what it needs. Requirements appear in the type, so a
missing dependency is a compile error rather than an `undefined` at runtime.

## 1. One service per capability, in its owner slice

Define the service in the slice that owns it, as a `Context.Service` class with
a static layer. Name the key `"stargate/<slice>/<Name>"`. Build methods with
`Effect.fn("Name.method")` and return them through `Name.of(...)`.

```ts
import { Context, Effect, Layer, Schema } from "effect";

export class ReplyQueueError extends Schema.TaggedError<ReplyQueueError>()(
  "ReplyQueueError",
  { operation: Schema.Literals(["enqueue", "next"]) },
) {}

export class ReplyQueue extends Context.Service<
  ReplyQueue,
  {
    enqueue(text: string): Effect.Effect<void, ReplyQueueError>;
    readonly next: Effect.Effect<string | undefined, ReplyQueueError>;
  }
>()("stargate/gateway/ReplyQueue") {
  static readonly layer = Layer.effect(
    ReplyQueue,
    Effect.gen(function* () {
      const rows: string[] = [];

      const enqueue = Effect.fn("ReplyQueue.enqueue")(function* (text: string) {
        rows.push(text);
      });

      return ReplyQueue.of({
        enqueue,
        next: Effect.sync(() => rows.shift()),
      });
    }),
  );
}
```

- Only `src/app` composes layers across slices. A slice exports its service
  class from a public file; the dependency rules in `docs/design.md` still
  apply to the import.
- `static readonly layer` is the real implementation. `layerTest` is a
  complete in-memory implementation when tests need one. A parameterised layer
  is a static function; bind each call to a constant once (rule 5).
- Keep a constructor named `make<Name>` local to its module by default; export
  it only when a test needs it. Runtime code imports the layer and yields the
  service. The lint rule `anti-slop-effect/no-service-constructor-imports`
  rejects named relative `make<Name>` imports outside tests; it is a guard,
  not an access boundary, so do not rely on it alone.
- Refer to the service type as `ReplyQueue["Service"]`.

## 2. Methods need nothing; the layer resolves dependencies once

Yield dependencies while building the layer and close over them. A service
method has `R = never`. Leave services owned by other slices in the layer's
requirements; `src/app` provides them.

```ts
import { Context, Effect, Layer } from "effect";

class Clockwork extends Context.Service<
  Clockwork,
  { readonly now: Effect.Effect<number> }
>()("stargate/lib/Clockwork") {}

export class Greeter extends Context.Service<
  Greeter,
  { greet(name: string): Effect.Effect<string> }
>()("stargate/chat/Greeter") {
  // Layer<Greeter, never, Clockwork>: Clockwork stays required.
  static readonly layer = Layer.effect(
    Greeter,
    Effect.gen(function* () {
      const clock = yield* Clockwork;

      const greet = Effect.fn("Greeter.greet")(function* (name: string) {
        const at = yield* clock.now;

        return `hello ${name} at ${at}`;
      });

      return Greeter.of({ greet });
    }),
  );
}
```

Prefer `const x = yield* X` to `X.use(...)` in application code. `use` hides the
dependency; keep it for bridge sites and tests.

## 3. Ambient values: provided services and references

Stargate does not use AsyncLocalStorage; do not add it. Values that belong to
one turn or one bot are services provided at the boundary that knows them:

```ts
import { Context, Effect } from "effect";

export class CurrentConversation extends Context.Service<
  CurrentConversation,
  { readonly key: string; readonly bot: string }
>()("stargate/gateway/CurrentConversation") {}

declare const runTurn: Effect.Effect<void, never, CurrentConversation>;

export const work = (key: string, bot: string) =>
  runTurn.pipe(
    Effect.provideService(CurrentConversation, { key, bot }),
    Effect.annotateLogs({ conversation: key, bot }),
  );
```

`Context.Reference` is for values with a real, safe default: tunables, poll
intervals, feature defaults. Never hide credentials, persistence, transports
or authority behind a reference default.

```ts
import { Context, Effect } from "effect";

export const ConnectionTiming = Context.Reference<{
  readonly connectTimeoutMs: number;
  readonly retryMs: number;
}>("stargate/app/ConnectionTiming", {
  defaultValue: () => ({ connectTimeoutMs: 600_000, retryMs: 250 }),
});

export const fast = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(ConnectionTiming, {
      connectTimeoutMs: 50,
      retryMs: 1,
    }),
  );
```

Context does not reach callbacks that an SDK runs outside the fiber. Capture a
runner for those (see [promise-boundaries.md](promise-boundaries.md)).

## 4. Compose with `provide`; expose with `provideMerge` on purpose

`A.pipe(Layer.provide(B))` satisfies A from B and outputs only A.
`Layer.provideMerge(B)` also outputs B; use it only when callers or tests need
B too, never to make an error go away. `Layer.mergeAll` builds side by side; it
must not contain layers that need each other.

Annotate exported layers (`Layer.Layer<Out, Err, In>`) so a leaked requirement
shows at the definition.

## 5. Layers are shared by reference

Within one build, the same layer value is built once. Calling a layer factory
twice builds twice: two SQLite handles, two sockets. Bind parameterised layers
to a constant and reuse that value. Use `Layer.fresh` only when a separate
instance is the point.

## 6. Provide once, at the root

`src/app` composes one application layer. `Effect.provide(layer)` inside a slice
or a service method rebuilds that layer per call and ends its resources with
the call. Exceptions: `Effect.provide(SomeLayerMap.get(key))`, and tests.

## 7. The process is a launched layer

Target shape for `src/main.ts`: transports, workers, cron, the dashboard and
notification intake are layers. Background loops are `Layer.effectDiscard`
plus `Effect.forkScoped`; `Layer.launch` keeps them alive until interruption,
then closes scopes in reverse order.

```ts
import { Cause, Effect, Exit, Layer, Runtime, Schedule } from "effect";

export function launch<E>(app: Layer.Layer<never, E>) {
  let requested = false;

  const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
    const stop = () => {
      requested = true;
      fiber.interruptUnsafe(fiber.id);
    };

    fiber.addObserver((exit) => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      teardown(exit, (code) => process.exit(code));
    });
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });

  runMain(Layer.launch(app), {
    disableErrorReporting: true,
    // Exit 0 only after a requested shutdown drained cleanly; else 1.
    teardown: (exit, onExit) => {
      const clean =
        Exit.isSuccess(exit) ||
        (requested && Cause.hasInterruptsOnly(exit.cause));

      onExit(clean ? 0 : 1);
    },
  });
}

const Poller = Layer.effectDiscard(
  Effect.logDebug("poll").pipe(
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.forkScoped,
  ),
);

export const start = () => {
  launch(Poller);
};
```

`Runtime.makeRunMain` is in core, so this needs no new dependency.
`@effect/platform-bun@4.1.0` exists and provides `BunRuntime.runMain`. Add it
only when another platform module is needed too. Two options are not
optional for Stargate:

- `disableErrorReporting: true`. Otherwise `runMain` logs the raw failure
  cause through the default logger, outside the application layer and its
  pino bridge. Keep the fixed diagnostics in `src/main.ts`.
- An explicit teardown. The default maps an interrupted program (a shutdown
  signal) to exit code 130. Stargate exits 0 only after a requested shutdown
  drained cleanly, and 1 after `RuntimeStopped` or an interruption nobody
  requested.

Keep Stargate's lifecycle guarantees. Workers start only after every bot has
connected, and stop only after every intake has closed. Layer dependencies
alone cannot express both, because a layer releases in reverse build order. A
worker layer that depends on the transport layer starts after it, but also
stops before it, while intake still accepts events. A transport layer that
depends on workers closes intake first, but starts the workers before a later
connection can fail. Use an explicit readiness barrier (a
`Deferred` completed when all connections succeed) for the start, and a
separate intake-close phase for the stop. Keep the existing ordered
finalizers until `tests/runtime.test.ts` passes unchanged under the new
arrangement.

## 8. Keyed resources: `LayerMap` or a scoped loop

Registrations are fixed per configuration snapshot. Build per-bot resources
in one discard layer that loops over the registrations and forks each into the
layer scope. Use `LayerMap.Service` when resources are looked up on demand by
key, released when idle, or rebuilt for one key on reload with `invalidate`.

## 9. Existing classes may be the service shape during migration

A store or engine with many synchronous methods can become a service whose
shape is the existing class, owned by a scoped layer. Callers stay unchanged;
the layer owns open and close. Convert the methods to Effects later, when
their callers are Effect code.

```ts
import { Database } from "bun:sqlite";
import { Context, Effect, Layer } from "effect";

class CounterStore {
  constructor(private readonly db: Database) {
    db.run("create table if not exists hits (n integer)");
  }

  count() {
    return this.db.query("select count(*) as n from hits").get();
  }
}

export class Counters extends Context.Service<Counters, CounterStore>()(
  "stargate/lib/Counters",
) {
  static readonly layerAt = (path: string) =>
    Layer.effect(
      Counters,
      Effect.gen(function* () {
        // Own the handle first, so a failed schema setup still closes it.
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(path)),
          (handle) =>
            Effect.sync(() => {
              handle.close();
            }),
        );

        return new CounterStore(db);
      }),
    );
}
```

## 10. When not to make a service

Keep pure functions plain: routing, access checks, chunking, formatting,
parsing and schema transforms. Inside the composition root, passing a built
value straight to a factory is fine. Make something a service when another
implementation exists, a test must replace it, or something else owns its
lifetime.
