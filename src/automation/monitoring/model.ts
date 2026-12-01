import { Schema } from "effect";
import { monitoringName } from "../../config/settings-schema";

export const findingSchema = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,256}$/)),
  reference: monitoringName,
  firstSeen: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: 8.64e15 }),
  ),
  lastSeen: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: 8.64e15 }),
  ),
  count: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  severity: Schema.Literals(["fatal", "error", "warning", "info", "unknown"]),
  url: Schema.String.check(
    Schema.isMaxLength(2048),
    Schema.isPattern(
      /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9./_~%?&=+#:()-]*$/,
    ),
  ),
});

export type MonitoringFinding = typeof findingSchema.Type;

export type MonitoringWindow = { from: number; to: number };

export type MonitoringSource = (
  window: MonitoringWindow,
  signal: AbortSignal,
) => AsyncIterable<MonitoringFinding>;

export type MonitoringContext = {
  environment: string;
  service: string;
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
};
