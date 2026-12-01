import { Result, Schema } from "effect";
import type { IncidentMonitoringConfig } from "../../config/settings-schema";
import { ProviderPollError, checkProviderResponse } from "./http";
import { failureFindings, failureWindow } from "./http-failures";
import type { MonitoringContext, MonitoringSource } from "./model";

type DatadogConfig = Extract<
  IncidentMonitoringConfig["source"],
  { type: "datadog" }
>;

const timeseries = Schema.Array(
  Schema.Struct({
    time: Schema.String,
    value: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);

const bucket = Schema.Struct({
  computes: Schema.Record(Schema.String, timeseries),
});

const complete = Schema.Struct({
  status: Schema.optional(Schema.Literal("done")),
  warnings: Schema.optional(
    Schema.Array(Schema.Unknown).check(Schema.isMaxLength(0)),
  ),
});

const decodeLogs = Schema.decodeUnknownResult(
  Schema.Struct({
    data: Schema.Struct({
      buckets: Schema.Array(bucket).check(Schema.isMaxLength(1)),
    }),
    meta: Schema.optional(complete),
  }),
);

export function datadogSource(
  config: DatadogConfig,
  context: MonitoringContext,
): MonitoringSource {
  const { site, tokenEnv, index, statusAttribute, failureThreshold } = config;
  const { service, environment } = context;
  const query = `service:"${service}" env:"${environment}" ${statusAttribute}:[500 TO 599]`;
  const key = [site, index ?? "all", statusAttribute.slice(1)].join(":");

  const app = ["datadoghq.com", "datadoghq.eu", "ddog-gov.com"].includes(site)
    ? `app.${site}`
    : site;

  return async function* (scan, signal) {
    const token = context.env[tokenEnv]?.trim();

    if (!token) {
      throw new ProviderPollError();
    }

    const window = failureWindow(scan);

    const response = await context.fetch(
      `https://api.${site}/api/v2/logs/analytics/aggregate`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          compute: [
            { aggregation: "count", interval: "5m", type: "timeseries" },
          ],
          filter: {
            from: new Date(window.from).toISOString(),
            to: new Date(window.to).toISOString(),
            query,
            ...(index && { indexes: [index] }),
          },
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        redirect: "error",
      },
    );

    await checkProviderResponse(response);
    const result = decodeLogs(await response.json());

    if (Result.isFailure(result)) {
      throw new ProviderPollError();
    }

    const [series] = Object.values(
      result.success.data.buckets[0]?.computes ?? {},
    );

    const buckets = new Map(
      series?.map(({ time, value }) => [Date.parse(time), value]),
    );

    yield* failureFindings(
      window,
      buckets,
      failureThreshold,
      key,
      `https://${app}/logs`,
    );
  };
}
