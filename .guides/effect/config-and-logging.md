# Configuration, secrets and logging

## 1. `stargate.json` is decoded once and provided as a service

`src/config/composition.ts` owns configuration composition and Schema
decoding. Decode once at startup or reload, then provide the result to the
code that needs it as a service (or a narrower service per slice). Do not
re-read or re-decode the file deeper in the program, and do not import a
module-level configuration singleton.

```ts
import { Context, Layer } from "effect";

interface CronSettings {
  readonly enabled: boolean;
  readonly timezone: string;
}

export class CronConfig extends Context.Service<CronConfig, CronSettings>()(
  "stargate/automation/CronConfig",
) {
  static readonly layerTest = (settings: CronSettings) =>
    Layer.succeed(CronConfig, settings);
}
```

A live reload rebuilds the layers that depend on changed settings
(`LayerMap.invalidate`, or a new snapshot service) and keeps the existing
reload transaction rules.

## 2. Environment values go through `Config`

New Effect code reads environment knobs with `Config` (`Config.String`,
`Config.Int`, `Config.Boolean`, `Config.Duration`, `Config.Literals`,
`Config.schema`) and never touches `process.env`. `Config.withDefault` covers
absence only; a malformed value still fails.

```ts
import { Config, ConfigProvider, Duration, Effect } from "effect";

export const PreviewInterval = Config.Duration(
  "STARGATE_EXAMPLE_PREVIEW_INTERVAL",
).pipe(Config.withDefault(Duration.seconds(2)));

export const intervalInTest = Effect.gen(function* () {
  return yield* PreviewInterval;
}).pipe(
  Effect.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        STARGATE_EXAMPLE_PREVIEW_INTERVAL: "500 millis",
      }),
    ),
  ),
);
```

Converting an existing environment read must keep its exact accepted values.
`Config.Boolean` accepts `true`, `yes`, `on` and `1`; a flag that today
enables only on the exact string `"1"` (for example
`STARGATE_CREW_EXCLUSIVE_INPUT`, which guards resuming uncertain crew work)
must keep that check and its precedence below explicit options. Providers
also treat an empty value as missing, so `withDefault` turns a blank
setting into the default. When blank must be an error, build the provider
with `preserveEmptyStrings: true` and decode with a schema that rejects
blanks. A default is returned as given, not decoded: give it the decoded
type (`Duration.seconds(2)`, not `"2 seconds"`).

Today the companion `.env` file is copied into `process.env` at startup
because `secret()` in `src/lib/credentials.ts` and trusted backend modules
read it there. Keep that seeding until those readers move to a provided
configuration; it is a migration batch, not a per-file change.

## 3. Secrets are `Redacted` until the call that needs them

Read secrets with `Config.Redacted` or decode them with a Redacted schema.
Unwrap with `Redacted.value` only in the call that sends them. Never put a
secret, token, prompt or header in an error field, log annotation or span
attribute. Never accept a secret as a CLI argument.

## 4. Log through Effect, write through pino

Effect code logs with `Effect.logDebug`, `logInfo`, `logWarning` and
`logError`, and adds context with `Effect.annotateLogs` and
`Effect.withLogSpan`, not by building message strings. The process keeps one
pino root as the sink: one Effect logger, installed once at the root, writes
to it.

```ts
import { Layer, Logger, References } from "effect";
import pino from "pino";

const root = pino({ level: "info" });

const PinoLogger = Logger.make(({ logLevel, message, fiber }) => {
  const fields = fiber.getRef(References.CurrentLogAnnotations);
  const text = (Array.isArray(message) ? message : [message])
    .filter((part) => typeof part === "string")
    .join(" ");

  switch (logLevel) {
    case "Fatal":
    case "Error":
      root.error(fields, text);
      break;
    case "Warn":
      root.warn(fields, text);
      break;
    case "Info":
      root.info(fields, text);
      break;
    default:
      root.debug(fields, text);
  }
});

export const PinoLogs = Logger.layer([PinoLogger]);
export const QuietLogs = Layer.succeed(References.MinimumLogLevel, "None");
```

The bridge drops non-string message parts on purpose, so an error object
passed by mistake is not serialised. Promise classes that take a pino
`Logger` keep it until they are converted; give them the same root or a
`child` of it. `console.*` is for CLI output only.

## 5. Trace with `Effect.fn` names

Name reusable effects `Effect.fn("Service.method")`; the name gives a span and
better stack traces. Use `Effect.fnUntraced` for hot-path helpers (per-message
parsing, queue polling). For inline blocks use `Effect.withSpan`. Pass extra
behaviour as trailing arguments to `Effect.fn`, not `.pipe` on the function.

No OTLP exporter is configured. Adding one is a feature behind a default-off
configuration flag, provided once at the outermost layer, with URL and header
capture disabled.
