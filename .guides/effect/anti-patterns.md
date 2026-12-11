# Anti-patterns and review checklist

## Anti-patterns

1. **New `Effect.run*` roots.** Each starts a fiber with no services, no log
   annotations and no parent. Use the inner Effect, a captured context, a
   `FiberSet` runtime or one `ManagedRuntime` per host
   ([promise-boundaries.md](promise-boundaries.md)).
2. **Effect → Promise → Effect sandwiches.** For example, `runAbortable`
   inside a method that an Effect supervisor calls through `abortable`. Pass
   the Effect through instead.
3. **Methods that leak requirements.** `query(): Effect<Rows, E, Config>`
   makes every caller provide `Config`. Resolve dependencies in the layer.
4. **`Effect.provide(layer)` in slice code.** It rebuilds the layer per call
   and ends its resources with the call. Provide once in `src/app`.
5. **Calling a layer factory twice.** Two calls build two resources.
6. **`Layer.mergeAll` of layers that need each other,** and `provideMerge`
   used only to make an error disappear.
7. **Functions that only wrap `Effect.gen`.** Use `Effect.fn("Name")` or
   `Effect.fnUntraced`; do not call `.pipe` on an `Effect.fn`.
8. **Zero-argument functions returning an Effect.** An Effect is already lazy;
   expose `readonly check: Effect.Effect<boolean>`.
9. **`return Effect.x` inside a generator.** It returns an Effect of an
   Effect. Write `return yield* ...`.
10. **`try`/`catch` in `Effect.gen`, `catch: (e) => e`, `Error` in `E`,
    `instanceof` on tagged errors.** Use tagged errors and `catchTag`.
11. **Catch-alls that swallow interruption.** Check `Cause.hasInterruptsOnly`
    before recovering from a cause.
12. **Detached or unscoped fibers** (`forkDetach`, `runFork`, `void promise`)
    for service work.
13. **Module-level mutable state as a dependency** (`let current`, a
    module `Map` of live controls, a test-only setter). Own it in a service.
    The Pi harness pool is a documented exception: it is shared across
    separately loaded plugin locations.
14. **Platform globals in Effect code:** `process.env`, `Date.now()`,
    `new Date()`, `setTimeout`, `setInterval`, `Math.random()`,
    `crypto.randomUUID()`, `console.*`, `JSON.parse` of untrusted input and
    `Schema.decodeUnknownSync`. Use `Config`, `Clock`, `DateTime`,
    `Effect.sleep`, `Schedule`, `Random`, `Effect.log*` and
    `Schema.decodeUnknownEffect`.
15. **`Effect.tryPromise` where cleanup must finish first.** It returns before
    the Promise settles; use `abortable`.
16. **A signal parameter with a default or behind `...args`.** The callback's
    `length` is zero, so Effect passes no signal.
17. **Effect 3 names and v3 documentation.** See the table in
    [README.md](README.md).
18. **Retrying side effects.** Never retry tool execution or an ambiguous
    write; record the uncertain outcome.
19. **Replacing the durable queue with an in-memory one.** Persist before
    ACK; in-memory queues only wake workers.
20. **A `runMain` with default reporting and teardown.** It logs raw causes
    outside the application's logger and exits 130 after a normal shutdown.
    Pass `disableErrorReporting: true` and Stargate's exit policy.
21. **Converting for its own sake.** Pure functions, schema transforms and
    single synchronous transactions stay plain. Convert code when its batch
    in `docs/effect-services-migration.md` comes up, not opportunistically
    inside an unrelated change.

## Review checklist

For every diff that adds or converts Effect code:

- [ ] Each new service is a `Context.Service` in its owner slice with key
      `"stargate/<slice>/<Name>"`, a static layer, and methods with
      `R = never`.
- [ ] No new `Effect.run*` call outside the entry point, `src/lib/effect.ts`
      or a commented host bridge.
- [ ] Layers are provided once, in `src/app` or a test.
- [ ] Resources are acquired with `acquireRelease` in the owning layer;
      background work is `forkScoped`.
- [ ] Promise calls that drive agent work or SQLite writes use `abortable`;
      every Promise callback declares `signal` as a plain parameter.
- [ ] Failures are `Schema.TaggedError` with safe fields; causes are never
      logged; recovery is by tag with no catch-all.
- [ ] Interruption is not converted into failure or success.
- [ ] Shutdown order is unchanged: intake closes, workers drain, then
      backends, stores and the lock close. `tests/runtime.test.ts` passes
      unchanged.
- [ ] Effect code uses `Clock`, `Config` and `Effect.log*`, not globals.
- [ ] Tests return `Effect.runPromise(...)`, use a fresh layer, real SQLite,
      and no module mocks.
- [ ] Persist-before-ACK, no tool replay and fail-closed access still hold.
- [ ] The architecture baseline is refreshed if module counts or edges
      changed; crew plugin closure changes are called out.
