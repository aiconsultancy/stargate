# Testing Effect code with `bun:test`

Stargate tests use `bun:test`, real SQLite in temporary directories, local
HTTP fixtures and fake transport delivery. `@effect/vitest` is not installed
and is not needed: everything below uses core `effect`.

## 1. Return the Promise

A test that returns an `Effect` instead of a Promise passes without running
it. Every Effect test returns `Effect.runPromise(...)`.

```ts
import { expect, test } from "bun:test";
import { Context, Effect, Layer, Ref } from "effect";

class Outbox extends Context.Service<
  Outbox,
  {
    send(text: string): Effect.Effect<void>;
    readonly sent: Effect.Effect<ReadonlyArray<string>>;
  }
>()("test/Outbox") {
  static readonly layerTest = Layer.effect(
    Outbox,
    Effect.gen(function* () {
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);

      return Outbox.of({
        send: (text) => Ref.update(sent, (all) => [...all, text]),
        sent: Ref.get(sent),
      });
    }),
  );
}

test("records a send", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const outbox = yield* Outbox;

      yield* outbox.send("hello");
      expect(yield* outbox.sent).toEqual(["hello"]);
    }).pipe(Effect.provide(Outbox.layerTest)),
  ));
```

## 2. A fresh layer per test

Provide the layer inside each test so no state leaks between tests. Share a
layer across a `describe` only for an expensive fixture that tests do not
mutate: `ManagedRuntime.make(layer)` in the block and
`afterAll(() => runtime.dispose())`.

## 3. Test the real service with test dependencies

Build the service under test from its real layer and provide fakes for its
dependencies. `Layer.provideMerge` keeps the fakes visible so the test can
inspect them. Real `bun:sqlite` in a temporary directory is a fine dependency;
acquire the directory with `Effect.acquireRelease` so it is removed when the
test scope closes.

## 4. Fakes are complete; partial fakes fail loudly

- `Layer.succeed(Service, Service.of({...}))` for a complete fake.
- `Layer.mock(Service, { onlyWhatTheTestUses })`: an unexpected call to a
  missing member dies, so the test fails instead of passing silently.
- No module mocking (`mock.module`); the anti-slop lint rule
  `no-module-mocking` already forbids it.

## 5. Control time with `TestClock`

`TestClock` from `effect/testing` works under `bun:test`. Fork the sleeper,
then adjust the clock. It only controls code that uses `Effect.sleep`,
`Schedule` and `Clock`, which is why Effect code must not call `setTimeout` or
`Date.now()`.

```ts
import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

test("a one-hour wait finishes without waiting", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.sleep("1 hour").pipe(Effect.as("done")),
      );

      yield* TestClock.adjust("1 hour");
      expect(yield* Fiber.join(fiber)).toBe("done");
    }).pipe(Effect.provide(TestClock.layer())),
  ));
```

## 6. Assert failures as values

Use `Effect.flip` or `Effect.runPromiseExit` and assert on the tag, not on a
rejected Promise with a squashed cause.

```ts
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";

class EmptyPrompt extends Schema.TaggedError<EmptyPrompt>()(
  "EmptyPrompt",
  {},
) {}

const check = (text: string) =>
  text === "" ? Effect.fail(new EmptyPrompt()) : Effect.succeed(text);

test("an empty prompt fails with EmptyPrompt", async () => {
  const error = await Effect.runPromise(Effect.flip(check("")));

  expect(error._tag).toBe("EmptyPrompt");
});
```

## 7. Configuration and logs

- Provide configuration with
  `ConfigProvider.layer(ConfigProvider.fromUnknown({...}))` or the service's
  `layerTest(value)`; do not mutate `process.env` in new tests.
- Silence logs with `Layer.succeed(References.MinimumLogLevel, "None")`, or
  install a `Logger.make` that collects lines to assert on.

## 8. Cancellation and shutdown order

Fork, interrupt, and assert finalizer order; or run with `{ signal }` and
abort. `tests/effect.test.ts` covers `abortable` this way, and
`tests/runtime.test.ts` covers shutdown order. Any change that moves a
resource into a layer must keep those shutdown-order tests passing unchanged.

## 9. Synchronise, do not sleep

Wait on a `Deferred`, `Queue`, `Latch` or `Ref` condition, not a timer. Real
time in a test is a flake source.
