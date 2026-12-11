# Promise boundaries

Stargate keeps some Promise contracts on purpose. Trusted backend modules
implement the Promise `AgentBackend` interface in `src/backends/backend.ts`.
The OpenCode plugin host calls Promise and Effect entry points. SDKs (Slack,
Teams, OpenCode, Claude, Codex, ACP) are Promise or callback APIs. These rules
decide how Effect code crosses those edges without losing cancellation,
context or error safety.

## 1. Effect calling Promise code: choose by cleanup

Stargate rule: cancelling a wait must also stop the underlying agent work, and
cleanup must finish before the owning scope closes its stores.

| The Promise...                                                     | Use                                           |
| ------------------------------------------------------------------ | --------------------------------------------- |
| drives agent work, writes SQLite or must settle before scope close | `abortable` from `src/lib/effect.ts`          |
| is a read or request whose late settlement is harmless             | `Effect.tryPromise({ try: (signal) => ... })` |
| cannot fail except by a bug                                        | `Effect.promise((signal) => ...)`             |

`Effect.tryPromise` aborts its signal on interruption and returns at once; the
Promise settles later. `abortable` aborts the signal, then keeps the fiber in
its finalizer until the Promise settles.

```ts
import { Effect, Schema } from "effect";

import { abortable } from "../../src/lib/effect";

export class PromptFailed extends Schema.TaggedError<PromptFailed>()(
  "PromptFailed",
  { backend: Schema.String, cause: Schema.Defect() },
) {}

declare function prompt(text: string, signal: AbortSignal): Promise<string>;
declare function readStatus(signal: AbortSignal): Promise<string>;

export const turn = (text: string) =>
  abortable(
    (signal) => prompt(text, signal),
    (cause) => new PromptFailed({ backend: "opencode", cause }),
  );

export const status = Effect.tryPromise({
  try: (signal) => readStatus(signal),
  catch: (cause) => new PromptFailed({ backend: "opencode", cause }),
});
```

**Declare `signal` as a plain parameter.** `Effect.promise` and
`Effect.tryPromise` create the signal only when the callback's `length` is not
zero (`node_modules/effect/src/internal/effect.ts`, `f.length !== 0`). A
default value, a rest parameter or a wrapper that forwards `...args` has
length zero. The callback then receives `undefined` and interruption never
reaches the SDK.

```ts
declare function readStatus(signal?: AbortSignal): Promise<string>;

// Wrong: length 0, so signal is undefined and the request is never aborted.
export const wrong = (signal: AbortSignal = AbortSignal.timeout(1000)) =>
  readStatus(signal);
```

## 2. Promise code calling Effect code

Every `Effect.run*` call starts a new root fiber with an empty context: no
services, no log annotations, no parent to interrupt it. New roots are allowed
only in:

- the process entry point (`src/main.ts` and `src/app`);
- `src/lib/effect.ts`;
- a named host bridge, with a comment that names the host API requiring it.

Inside Effect code that must hand a callback to Promise code, capture the
context once and run with it:

```ts
import { Context, Effect } from "effect";

class Outbox extends Context.Service<
  Outbox,
  { post(text: string): Effect.Effect<void> }
>()("stargate/chat/Outbox") {}

declare function onSdkMessage(
  listener: (text: string, signal: AbortSignal) => Promise<void>,
): void;

export const listen = Effect.gen(function* () {
  const context = yield* Effect.context<Outbox>();
  const run = Effect.runPromiseWith(context);

  onSdkMessage((text, signal) =>
    run(
      Outbox.use((outbox) => outbox.post(text)),
      { signal },
    ),
  );
});
```

When the callbacks belong to a layer's lifetime (a socket listener, an SDK
event stream), use `FiberSet.makeRuntimePromise<R>()` inside the layer. Its
fibers close with the layer scope, so shutdown interrupts them.

When the host is not Effect at all (a plugin hook, a test helper), build one
`ManagedRuntime` from the layer that host needs, run with `{ signal }`, and
dispose it when the host shuts down. A failed layer build is cached; dispose
and rebuild instead of retrying around the runtime.

## 3. Translate the exit, never rethrow a raw cause

A Promise caller must get a stable outcome. Use `runPromiseExit`, tell
interruption apart from failure, map tags to public errors, and keep raw
causes out of logs and messages.

```ts
import { Cause, Effect, Exit, Option, Schema } from "effect";

class QueueFull extends Schema.TaggedError<QueueFull>()("QueueFull", {}) {}

declare const accept: Effect.Effect<number, QueueFull>;

export async function acceptForHost(signal: AbortSignal) {
  const exit = await Effect.runPromiseExit(accept, { signal });

  if (Exit.isSuccess(exit)) {
    return { status: "accepted", id: exit.value } as const;
  }

  if (Cause.hasInterruptsOnly(exit.cause)) {
    return { status: "cancelled" } as const;
  }

  const error = Cause.findErrorOption(exit.cause);

  return Option.isSome(error)
    ? ({ status: "busy" } as const)
    : ({ status: "unavailable" } as const);
}
```

## 4. The backend adapter contract stays Promise-based

Trusted modules implement the Promise `AgentBackend` interface and keep doing
so. `TranscriptUnavailable` keeps its constructor and `instanceof` behaviour
at that contract. Lift a backend into Effect at one place, inside the layer
that owns it:

- one service per backend registration, whose methods call the Promise
  methods through `abortable` with the fiber's signal;
- one error mapping per method, from known classes (`TranscriptUnavailable`,
  `BackendFailure`) to tagged errors; anything else is a typed failure with
  the cause kept in a `Schema.Defect()` field and never logged;
- optional methods become `Option` or a typed "unsupported" result, never a
  thrown `TypeError`.

Do not change the Promise interface to make the lift easier.

## 5. The OpenCode plugin host

`plugins/opencode/crew/plugin.ts` uses `Plugin.define` from
`@opencode/plugin/effect`. Its `effect` receives a host `Scope`; resources
acquired there close with the plugin. Where an older host API accepts only one
cleanup callback, `resourceScope()` from `src/lib/effect.ts` is the bridge.

Every file in the crew plugin closure changes the plugin digest, which needs a
full OpenCode restart at release (`docs/design.md`). Batch closure changes;
do not touch closure files in an unrelated migration step.

## 6. During migration

`runAbortable(program, signal)` is the existing Promise boundary for callers
that own an `AbortSignal`. It is a new root, so it drops context. When the
caller becomes Effect code, replace the boundary with the inner Effect; do
not leave Effect → Promise → Effect sandwiches.
