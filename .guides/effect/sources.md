# Sources

Collected on 2026-12-11. Every API name in these guides was checked against
the installed `effect@4.1.0` in `node_modules/effect/src`, and every
TypeScript example type-checks against it under Stargate's `tsconfig.json`.
External sources often target other Effect versions; their patterns were
translated to 4.1.0, and names that do not exist in 4.1.0 were dropped.

## Primary

| Source                                                                               | Version | Used for                                                                                 |
| ------------------------------------------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------- |
| `node_modules/effect/AGENTS.md`, `ai-docs/src`, `src`                                | 4.1.0   | Every rule; the final authority after Stargate's `AGENTS.md`                             |
| <https://github.com/Effect-TS/effect/tree/effect%404.1.0> (`mise run effect-source`) | 4.1.0   | `migration/*.md`, `CONFIG.md`, `packages/sql/sqlite-bun`, `packages/vitest` internals    |
| <https://effect.website/docs/v4/>                                                    | 4       | Layers, memoisation, requirement leakage, errors, testing                                |
| <https://github.com/Effect-TS/office-hours/tree/62a6c4f>                             | 4.1.2   | Entry-file-only `Effect.provide`; low-level scope warnings                               |
| <https://github.com/Effect-TS/tsgo#lsp-based-linter>                                 | 4       | Named anti-patterns (`leakingRequirements`, `strictEffectProvide`, `effectNative` rules) |

## Production codebases

| Repository (commit)                                                 | Effect   | Patterns taken                                                                                                                                                                  |
| ------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <https://github.com/dmmulroy/rex-sdk> (`3abc1b2`)                   | 4.1.0    | Service file layout, dependencies kept required until the root, `make*` import ban, error messages, `ManagedRuntime.runPromiseExit` at a Promise host                           |
| <https://github.com/dmmulroy/cf-twitch> (`453f606`)                 | 4.1.4    | Durable inbox kept instead of Effect workflow; translate errors by tag, no catch-all; real SQLite and `TestClock` in tests                                                      |
| <https://github.com/dmmulroy/tunnels-sdk> (`5de2d26`)               | 4.0      | Lifting a public Promise interface into an Effect service; Promise facade over one runtime                                                                                      |
| <https://github.com/dmmulroy/shaledb> (`15dbcdc`)                   | 4.1.4    | Background work as a service; idempotent-only retries; an AsyncLocalStorage failure under cancellation                                                                          |
| <https://github.com/dmmulroy/cf-workflow-pool> (`73e0f2f`)          | 4.0.1    | `Context.Reference` for ambient per-fiber values                                                                                                                                |
| <https://github.com/dmmulroy/herdr-ts-sdk> (`0ee867a`)              | 4.0      | Scope-owned sockets and child processes; run Effects only at edges                                                                                                              |
| <https://github.com/UsefulSoftwareCo/executor> (`21bfe4b`)          | 4.2.1    | Contracts and implementation split; `Context.Reference` for optional ambient state; startup-phase errors; language-service diagnostics as errors; no module-level mutable state |
| <https://github.com/UsefulSoftwareCo/motel> (`b4638ef`)             | 4.0      | Bun daemon: scoped `bun:sqlite` service, `Layer.launch` entry point                                                                                                             |
| <https://github.com/RhysSullivan/effect-discord-perms> (`1e82626`)  | 4.1.1    | Long-running bot as layers; error categories for transient failures                                                                                                             |
| <https://github.com/kitlangton/skills> (`71195e3`, `skills/effect`) | 4.0.0    | Boundary rules, forked work in layer scope, `FiberMap` for keyed work, test stubs                                                                                               |
| <https://github.com/kitlangton/effect-solutions> (`09f82e6`)        | 4.0 beta | Methods with `R = never`; memoisation trap; the `use` wrapper for SDKs                                                                                                          |

## Talks and articles

- Effect Days 2025, "Effect for Domains at Vercel":
  <https://www.youtube.com/watch?v=VZpr91dU03c>. Incremental migration:
  typed errors first, then one isolated job, then services over SDKs.
- "Effect: the Good Parts, `use workflow`, and Vercel Domains":
  <https://www.youtube.com/watch?v=VR_MQH3opc8>. Containing Effect to one
  module; `tryPromise` first, then services.
- Cause & Effect #4: <https://www.youtube.com/watch?v=rPKohHGPqCY>. Layers
  are the only unfamiliar part; DI makes local end-to-end tests possible.
- typeonce.dev, "How to implement a backend with Effect":
  <https://www.typeonce.dev/article/how-to-implement-a-backend-with-effect>
  (Effect 3.13; structure only).
- Effect Days 2026, "Building an Apps Framework on Effect" (10 December 2026)
  had no published recording when these guides were written. Revisit it when
  the video is available.

## Conflicts resolved

- Service style: named classes with a static layer and path-shaped keys
  (official guide), not module-namespace style.
- `Effect.fn` for service methods; `Effect.fnUntraced` for hot-path helpers.
- `Layer.launch` with a `runMain` as the process entry point; `ManagedRuntime`
  only for non-Effect hosts (not "use `ManagedRuntime` everywhere").
- `bun:test` instead of `@effect/vitest`; the repository rule wins.
- No Effect SQL driver: Stargate keeps synchronous `bun:sqlite` stores behind
  scoped layers. `@effect/sql-sqlite-bun@4.1.0` exists; adopting it is a
  separate decision.
