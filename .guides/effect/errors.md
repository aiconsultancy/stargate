# Errors

Effect separates three outcomes:

- **Failure**: an expected result the caller may handle (a full queue, a
  refused send, an unavailable transcript). Typed, in the `E` channel.
- **Defect**: a bug or broken invariant. Untyped; it ends the fiber.
- **Interruption**: cancellation or shutdown. Not an error; never convert it
  into a failure or a success.

## 1. Define failures with `Schema.TaggedError`

Give each error a unique tag, the operation, a closed `reason` where several
causes share one error, and only safe identifiers. Keep a foreign error in a
`cause: Schema.Defect()` field; never put `Error` or `unknown` in `E`.

```ts
import { Schema } from "effect";

export class SlackSendFailed extends Schema.TaggedError<SlackSendFailed>()(
  "SlackSendFailed",
  {
    channel: Schema.String,
    reason: Schema.Literals(["rate-limited", "not-in-channel", "unknown"]),
    cause: Schema.Defect(),
  },
) {}
```

Stargate rules carry over: never log `cause`, raw SDK errors, prompts,
headers or credentials. Log the error's own safe fields, or a fixed message.

Existing public error classes stay where a contract needs them:
`TranscriptUnavailable` (backend contract), `CrewError` (crew tools) and
`RuntimeStopped` (process exit). Map them to tagged errors at the edge
instead of changing their shape.

## 2. Raise with `return yield*`

Tagged errors are yieldable. Always `return` so TypeScript narrows the rest of
the function. Declare `Effect.fn.Return<A, E>` when the error set is part of a
service's contract.

```ts
import { Effect, Schema } from "effect";

export class EmptyPrompt extends Schema.TaggedError<EmptyPrompt>()(
  "EmptyPrompt",
  {},
) {}

export const checkPrompt = Effect.fnUntraced(function* (
  text: string,
): Effect.fn.Return<string, EmptyPrompt> {
  if (text.trim() === "") {
    return yield* new EmptyPrompt();
  }

  return text;
});
```

## 3. Map `unknown` once, at the boundary

`Effect.tryPromise({ try, catch })` and `Effect.try({ try, catch })` with
`catch` returning a tagged error. Never `catch: (error) => error`; never bare
`Effect.tryPromise(thunk)` in a service (it yields `UnknownError`). See
[promise-boundaries.md](promise-boundaries.md) for when to use `abortable`.

No `try`/`catch` inside `Effect.gen`: it does not catch Effect failures.

## 4. Recover by tag, without a catch-all

`Effect.catchTag`, `Effect.catchTags`, `Effect.catchReason`. Leave a tag you
have not decided on in the error channel: a new failure must not compile into
a silent fallback.

```ts
import { Effect, Schema } from "effect";

class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  retryAfterSeconds: Schema.Number,
}) {}

class ChannelGone extends Schema.TaggedError<ChannelGone>()("ChannelGone", {
  channel: Schema.String,
}) {}

declare const send: Effect.Effect<void, RateLimited | ChannelGone>;

export const delivered = send.pipe(
  Effect.catchTags({
    RateLimited: (error) =>
      Effect.logWarning("Slack rate limited").pipe(
        Effect.annotateLogs({ retryAfter: error.retryAfterSeconds }),
      ),
    ChannelGone: () => Effect.logWarning("Slack channel unavailable"),
  }),
);
```

Use `Effect.mapError` only when every error in the channel has one meaning.
Pass it as a trailing argument to `Effect.fn`, not with `.pipe` on the
function.

## 5. Defects stop the fiber; supervisors decide

- Startup invariants and impossible states: `Effect.orDie`, `Layer.orDie`.
- A supervision boundary (one conversation's turn, one HTTP request) logs a
  fixed message and keeps the process alive with `Effect.catchCause`, after
  checking `Cause.hasInterruptsOnly` so shutdown is not swallowed.
- In Effect 4, typed recovery (`catch`, `catchTag`, `retry`) does not run
  when the cause also holds a defect.
- Never `orDie` an expected failure to avoid typing it.

## 6. Retry only what is safe to repeat

Retry with an explicit `Schedule` and a predicate on the error. Never retry an
operation that may have run tools, written a turn or produced an external side
effect unless it is idempotent. Delivery retries resend stored output; they
never call the backend. Interrupted execution has an uncertain outcome: record
it, do not replay it.

```ts
import { Effect, Schedule, Schema } from "effect";

class Transient extends Schema.TaggedError<Transient>()("Transient", {
  retryable: Schema.Boolean,
}) {}

declare const postStoredReply: Effect.Effect<void, Transient>;

export const posted = postStoredReply.pipe(
  Effect.retry({
    schedule: Schedule.exponential("250 millis").pipe(Schedule.jittered),
    times: 5,
    while: (error) => error.retryable,
  }),
);
```
