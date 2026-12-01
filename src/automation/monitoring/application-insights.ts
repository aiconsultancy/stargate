import { createHash } from "node:crypto";
import { Result, Schema } from "effect";
import type { IncidentMonitoringConfig } from "../../config/settings-schema";
import { failureFindings, failureWindow } from "./http-failures";
import { ProviderPollError, checkProviderResponse } from "./http";
import type { MonitoringContext, MonitoringSource } from "./model";

type AppInsightsConfig = Extract<
  IncidentMonitoringConfig["source"],
  { type: "application-insights" }
>;

const decodeToken = Schema.decodeUnknownResult(
  Schema.Struct({
    access_token: Schema.String,
    expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
);

const summaryRow = Schema.Tuple([
  Schema.String,
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
]);

const decodeLogs = Schema.decodeUnknownResult(
  Schema.Struct({
    error: Schema.optional(Schema.Null),
    tables: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        rows: Schema.Array(summaryRow),
      }),
    ),
  }),
);

export function applicationInsightsSource(
  config: AppInsightsConfig,
  context: MonitoringContext,
): MonitoringSource {
  const {
    workspaceId,
    applicationResourceId,
    tenantId,
    clientId,
    clientSecretEnv,
    failureThreshold,
  } = config;

  const identity = createHash("sha256")
    .update(applicationResourceId.toLowerCase())
    .digest("hex");

  const query = [
    `| where _ResourceId =~ '${applicationResourceId}'`,
    "| where toint(ResultCode) between (500 .. 599)",
    "| summarize failures = sum(coalesce(ItemCount, 1)) by bucket = bin(TimeGenerated, 5m)",
    "| project bucket, failures",
  ].join("\n");

  let token: { value: string; expiresAt: number } | undefined;

  async function authorize(signal: AbortSignal) {
    const now = Date.now();

    if (token && token.expiresAt > now + 60_000) {
      return token.value;
    }

    const secret = context.env[clientSecretEnv]?.trim();

    if (!secret) {
      throw new ProviderPollError();
    }

    const response = await context.fetch(
      `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
      {
        method: "POST",
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: secret,
          scope: "https://api.loganalytics.io/.default",
          grant_type: "client_credentials",
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        redirect: "error",
      },
    );

    await checkProviderResponse(response);
    const result = decodeToken(await response.json());

    if (Result.isFailure(result)) {
      throw new ProviderPollError();
    }

    token = {
      value: result.success.access_token,
      expiresAt: now + result.success.expires_in * 1000,
    };

    return token.value;
  }

  return async function* (scan, signal) {
    const window = failureWindow(scan);
    const from = new Date(window.from).toISOString();
    const to = new Date(window.to).toISOString();
    const bearer = await authorize(signal);

    const response = await context.fetch(
      `https://api.loganalytics.azure.com/v1/workspaces/${workspaceId}/query`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: `AppRequests\n| where TimeGenerated >= datetime(${from}) and TimeGenerated < datetime(${to})\n${query}`,
          timespan: `${from}/${to}`,
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        redirect: "error",
      },
    );

    if (response.status === 401) {
      token = undefined;
    }

    await checkProviderResponse(response);
    const result = decodeLogs(await response.json());

    if (Result.isFailure(result)) {
      throw new ProviderPollError();
    }

    const table = result.success.tables.find(
      ({ name }) => name === "PrimaryResult",
    );

    if (!table) {
      throw new ProviderPollError();
    }

    const buckets = new Map(
      table.rows.map(([time, count]) => [Date.parse(time), count]),
    );

    yield* failureFindings(
      window,
      buckets,
      failureThreshold,
      identity,
      `https://portal.azure.com/#resource${applicationResourceId}/logs`,
    );
  };
}
