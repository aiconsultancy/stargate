import { Result, Schema } from "effect";
import type { IncidentMonitoringConfig } from "../../config/settings-schema";
import { failureFindings, failureWindow } from "./http-failures";
import { ProviderPollError, checkProviderResponse } from "./http";
import type { MonitoringContext, MonitoringSource } from "./model";

type SupabaseConfig = Extract<
  IncidentMonitoringConfig["source"],
  { type: "supabase" }
>;

const nonnegativeInteger = Schema.Union([
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  Schema.String.check(Schema.isPattern(/^\d{1,15}$/)),
]);

const decodeLogs = Schema.decodeUnknownResult(
  Schema.Struct({
    error: Schema.optional(Schema.Null),
    result: Schema.Array(
      Schema.Struct({
        bucket: nonnegativeInteger,
        failures: nonnegativeInteger,
      }),
    ),
  }),
);

const query = [
  "SELECT toUnixTimestamp(toStartOfInterval(timestamp, INTERVAL 5 MINUTE, 'UTC')) AS bucket, count() AS failures",
  "FROM logs",
  "WHERE source = 'edge_logs' AND toInt32OrZero(log_attributes['response.status_code']) BETWEEN 500 AND 599",
  "GROUP BY bucket ORDER BY bucket",
].join("\n");

export function supabaseSource(
  config: SupabaseConfig,
  context: MonitoringContext,
): MonitoringSource {
  const { projectRef, tokenEnv, failureThreshold } = config;

  return async function* (scan, signal) {
    const token = context.env[tokenEnv]?.trim();

    if (!token) {
      throw new ProviderPollError();
    }

    const window = failureWindow(scan);

    const url = new URL(
      `https://api.supabase.com/v1/projects/${projectRef}/analytics/endpoints/logs`,
    );

    url.search = new URLSearchParams({
      sql: query,
      iso_timestamp_start: new Date(window.from).toISOString(),
      iso_timestamp_end: new Date(window.to).toISOString(),
    }).toString();

    const response = await context.fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      redirect: "error",
    });

    await checkProviderResponse(response);
    const result = decodeLogs(await response.json());

    if (Result.isFailure(result)) {
      throw new ProviderPollError();
    }

    const buckets = new Map(
      result.success.result.map(({ bucket, failures }) => [
        Number(bucket) * 1000,
        Number(failures),
      ]),
    );

    yield* failureFindings(
      window,
      buckets,
      failureThreshold,
      projectRef,
      `https://supabase.com/dashboard/project/${projectRef}/logs/edge-logs`,
    );
  };
}
