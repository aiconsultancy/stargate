# Effect guides for Stargate

These guides tell agents and reviewers how to write and migrate Stargate code
to idiomatic Effect 4. They apply the installed library to Stargate's own
constraints: Bun, `bun:test`, synchronous `bun:sqlite` stores, the Promise
backend adapter contract, the OpenCode plugin host and the safety rules in
`AGENTS.md`.

The direction is set in `docs/effect-services-migration.md`. Services and
layers own dependencies and lifetimes; code moves one batch at a time.

## Precedence

1. `AGENTS.md` safety, credential, delivery and Git rules.
2. The installed library: `node_modules/effect/AGENTS.md` (read it
   completely before writing Effect code), `node_modules/effect/ai-docs/src`
   and `node_modules/effect/src`.
3. These guides.
4. Everything else. Most pages on effect.website default to Effect 3; use
   only `/docs/v4/...` pages, and check every name against the installed
   source.

Run `mise run effect-source` to clone the Effect repository at the installed
version into `.local/effect` (ignored by Git). It adds `migration/*.md`,
`packages/effect/SCHEMA.md`, `packages/effect/CONFIG.md`, the platform and
SQL packages and upstream tests. Search it for patterns; never import it.

## Guides

| Guide                                                        | Read before                                                |
| ------------------------------------------------------------ | ---------------------------------------------------------- |
| [services-and-layers.md](services-and-layers.md)             | Adding or converting a service, layer or composition root  |
| [promise-boundaries.md](promise-boundaries.md)               | Calling Promise code from Effect, or Effect from Promises  |
| [errors.md](errors.md)                                       | Adding a failure, catching one, or crossing a boundary     |
| [resources-and-concurrency.md](resources-and-concurrency.md) | Opening anything that closes, forking, polling or retrying |
| [config-and-logging.md](config-and-logging.md)               | Reading settings or secrets, logging, tracing              |
| [testing.md](testing.md)                                     | Writing a test for Effect code                             |
| [anti-patterns.md](anti-patterns.md)                         | Reviewing a diff; includes the review checklist            |
| [sources.md](sources.md)                                     | Checking where a rule came from                            |

## Effect 3 names that do not exist in 4.1.0

| Effect 3                                                            | Effect 4.1.0                                              |
| ------------------------------------------------------------------- | --------------------------------------------------------- |
| `Context.Tag`, `Context.GenericTag`, `Effect.Tag`, `Effect.Service` | `Context.Service` with a `static readonly layer`          |
| `Layer.scoped`, `Layer.scopedDiscard`                               | `Layer.effect`, `Layer.effectDiscard`                     |
| `FiberRef`, `Effect.locally`                                        | `Context.Reference` and `Effect.provideService`           |
| `Effect.runtime`, `Runtime<R>`                                      | `Effect.context<R>()` and `Effect.runPromiseWith`         |
| `Effect.catchAll`, `Effect.catchAllCause`, `Effect.catchSome`       | `Effect.catch`, `Effect.catchCause`, `Effect.catchFilter` |
| `Effect.fork`, `Effect.forkDaemon`                                  | `Effect.forkChild`, `Effect.forkDetach`                   |
| `Effect.async`                                                      | `Effect.callback`                                         |
| `Config.string`, `Config.redacted`                                  | `Config.String`, `Config.Redacted`                        |
| `Schema.TaggedErrorClass`, uncalled `Schema.Defect`                 | `Schema.TaggedError`, `Schema.Defect()`                   |

`migration/v3-to-v4.md` in `.local/effect` is the complete table.
