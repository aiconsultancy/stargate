import { Result, Schema } from "effect";
import { ProviderPollError, checkProviderResponse } from "./http";
import type { IncidentMonitoringConfig } from "../../config/settings-schema";
import type { MonitoringContext, MonitoringSource } from "./model";

type SentryConfig = Extract<
  IncidentMonitoringConfig["source"],
  { type: "sentry" }
>;

const groupsSchema = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^\d{1,32}$/)),
    shortId: Schema.String.check(
      Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
    ),
    firstSeen: Schema.String,
    lastSeen: Schema.String,
    count: Schema.String.check(Schema.isPattern(/^\d{1,15}$/)),
    level: Schema.String,
  }),
);

const decodeGroups = Schema.decodeUnknownResult(groupsSchema);

const severitySchema = Schema.decodeUnknownOption(
  Schema.Literals(["fatal", "error", "warning", "info"]),
);

export function sentrySource(
  config: SentryConfig,
  context: MonitoringContext,
): MonitoringSource {
  const { organization, project, region, tokenEnv } = config;
  const scope = [region, organization, project, context.environment].join(":");

  return async function* ({ from, to }, signal) {
    const token = context.env[tokenEnv]?.trim();

    if (!token) {
      throw new ProviderPollError();
    }

    const url = new URL(
      `https://${region}.sentry.io/api/0/organizations/${organization}/issues/`,
    );

    url.search = new URLSearchParams({
      project,
      environment: context.environment,
      query: "is:unresolved issue.category:error",
      start: new Date(from).toISOString(),
      end: new Date(to).toISOString(),
      sort: "new",
      limit: "100",
    }).toString();

    const cursors = new Set<string>();

    for (let page = 0; page < 5; page += 1) {
      const response = await context.fetch(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });

      await checkProviderResponse(response);

      const results = decodeGroups(await response.json());

      if (Result.isFailure(results)) {
        throw new ProviderPollError();
      }

      for (const group of results.success) {
        const firstSeen = Date.parse(group.firstSeen);
        const lastSeen = Date.parse(group.lastSeen);

        if (!(firstSeen >= from && firstSeen <= to && lastSeen >= firstSeen)) {
          continue;
        }

        const level = severitySchema(group.level);

        yield {
          key: `${scope}:${group.id}`,
          reference: group.shortId,
          firstSeen,
          lastSeen,
          count: Number(group.count),
          severity: level.valueOrUndefined ?? "unknown",
          url: `https://${organization}.sentry.io/issues/${group.id}/`,
        };
      }

      const cursor = response.headers
        .get("link")
        ?.match(
          /<[^>]+>;\s*rel="next";\s*results="true";\s*cursor="([^"]+)"/,
        )?.[1];

      if (!cursor) {
        return;
      }

      if (cursors.has(cursor)) {
        throw new ProviderPollError();
      }

      cursors.add(cursor);
      url.searchParams.set("cursor", cursor);
    }

    throw new ProviderPollError();
  };
}
