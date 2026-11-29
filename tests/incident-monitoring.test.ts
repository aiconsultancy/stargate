import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { startIncidentMonitoring } from "../src/app/incident-monitoring";
import { createSource } from "../src/automation/monitoring/source";
import { configSchema } from "../src/config";
import type { IncidentMonitoringConfig } from "../src/config/settings-schema";
import example from "../stargate.example.json";
import {
  ACCESS,
  capturedLog,
  Clock,
  FakeApi,
  FakeSubspaceHttp,
  PROJECT,
  removeDirectories,
  silent,
  tempDirectory,
  TOKEN,
} from "./agent-dispatch-fixture";

afterEach(removeDirectories);

const timestamp = Date.parse("2026-11-29T12:17:00Z");

const common = {
  id: "website",
  service: "website",
  environment: "production",
  pollIntervalSeconds: 30,
};

const subspace = {
  api: {
    baseUrl: "https://subspace.example.com",
    tokenEnv: "DISPATCH_TOKEN",
    headersEnv: { "X-Access-Id": "DISPATCH_ACCESS" },
  },
  fleet: "example-fleet",
  projectId: PROJECT,
  tracker: "WEBSITE-1",
};

const sentry = {
  type: "sentry",
  organization: "example-org",
  project: "website",
  region: "de",
  tokenEnv: "SENTRY_TOKEN",
} as const;

const send = (
  fn: (url: URL, init?: RequestInit) => Response | Promise<Response>,
) => ((input, init) => fn(new URL(String(input)), init)) as typeof fetch;

const signal = () => new AbortController().signal;

function watch(input: object): IncidentMonitoringConfig {
  const config = Schema.decodeUnknownSync(configSchema)({
    ...example,
    incidentMonitoring: [input],
  });

  const result = config.incidentMonitoring?.[0];

  if (!result) {
    throw new Error("Expected an incident watch");
  }

  return result;
}

function sentryResponse(id: string, time: number) {
  return Response.json([
    {
      id,
      shortId: `WEB-${id}`,
      firstSeen: new Date(time - 1000).toISOString(),
      lastSeen: new Date(time).toISOString(),
      count: "12",
      level: "error",
      title: "Untrusted log text",
    },
  ]);
}

test("Sentry uses the configured region, filters by project and environment, and follows cursors", async () => {
  const source = await createSource(watch({ ...common, source: sentry }), {
    environment: "production",
    service: "website",
    env: { SENTRY_TOKEN: "synthetic-sentry-key" },
    fetch: send((url, init) => {
      expect(url.origin).toBe("https://de.sentry.io");
      expect(url.searchParams.get("project")).toBe("website");
      expect(url.searchParams.get("environment")).toBe("production");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer synthetic-sentry-key",
      );

      if (url.searchParams.get("cursor")) {
        return sentryResponse("2", timestamp);
      }

      const response = sentryResponse("1", timestamp);
      response.headers.set(
        "link",
        '<https://other.example.com>; rel="next"; results="true"; cursor="next"',
      );

      return response;
    }),
  });

  const findings = await Array.fromAsync(
    source({ from: timestamp - 900_000, to: timestamp }, signal()),
  );

  expect(findings.map(({ reference, count }) => [reference, count])).toEqual([
    ["WEB-1", 12],
    ["WEB-2", 12],
  ]);
  expect(JSON.stringify(findings)).not.toContain("Untrusted log text");
});

test("file-only retries a committed issue across a restart without duplicating it", async () => {
  const dataDirectory = await tempDirectory();
  const clock = new Clock(Date.now());
  const fake = new FakeApi(clock);
  fake.add({
    id: "WEBSITE-1",
    identifier: "WEBSITE-1",
    title: "Website production failures",
    type: "tracker",
  });
  const http = new FakeSubspaceHttp(fake);
  const { log, lines } = capturedLog();

  const config = watch({
    ...common,
    mode: "file-only",
    source: sentry,
    subspace,
  });

  const transport = {
    env: {
      SENTRY_TOKEN: "synthetic-sentry-key",
      DISPATCH_TOKEN: TOKEN,
      DISPATCH_ACCESS: ACCESS,
    },
    fetch: send((url, init) =>
      url.hostname === "de.sentry.io"
        ? sentryResponse("1", clock.now() - 2000)
        : http.fetch(url, init),
    ),
  };

  http.failures.set("create-idempotent", "lost");

  const first = await startIncidentMonitoring(
    config,
    dataDirectory,
    log,
    transport,
  );

  try {
    await first.poll(signal());
  } finally {
    first.close();
  }

  expect(fake.issues.get("monitoring-issue-1")).toMatchObject({
    readyForAgents: false,
    assigneeId: null,
  });
  expect(lines.some((line) => line.includes("finding will be retried"))).toBe(
    true,
  );
  expect(lines.join("\n")).not.toContain("synthetic-sentry-key");
  http.failures.delete("create-idempotent");
  // The source no longer contains the finding. The local pending write survives.
  transport.fetch = send((url, init) =>
    url.hostname === "de.sentry.io" ? Response.json([]) : http.fetch(url, init),
  );

  const restarted = await startIncidentMonitoring(
    config,
    dataDirectory,
    log,
    transport,
  );

  try {
    await restarted.poll(signal());
    await restarted.poll(signal());
  } finally {
    restarted.close();
  }

  expect(
    http.requests.filter(({ path }) => path.endsWith("/issues/idempotent")),
  ).toHaveLength(2);
  expect(fake.issues.size).toBe(2);
  expect(fake.readyRaw()).toEqual([]);
});

test("the same provider finding can file under two configured trackers", async () => {
  const dataDirectory = await tempDirectory();
  const clock = new Clock(Date.now());
  const api = new FakeApi(clock);
  const http = new FakeSubspaceHttp(api);

  for (const tracker of ["WEB-1", "WEB-2"]) {
    api.add({ id: tracker, identifier: tracker, type: "tracker" });

    const config = watch({
      ...common,
      mode: "file-only",
      source: sentry,
      subspace: { ...subspace, tracker },
    });

    const monitor = await startIncidentMonitoring(
      config,
      dataDirectory,
      silent,
      {
        env: {
          SENTRY_TOKEN: "synthetic-sentry-key",
          DISPATCH_TOKEN: TOKEN,
          DISPATCH_ACCESS: ACCESS,
        },
        fetch: send((url, init) =>
          url.hostname === "de.sentry.io"
            ? sentryResponse("1", clock.now() - 2000)
            : http.fetch(url, init),
        ),
      },
    );

    try {
      await monitor.poll(signal());
      await monitor.poll(signal());
    } finally {
      monitor.close();
    }
  }

  expect(api.issues.size).toBe(4);
  expect(
    http.requests.filter(({ path }) => path.endsWith("/issues/idempotent")),
  ).toHaveLength(2);
});

test("observe mode starts without Subspace or a local queue", async () => {
  const directory = await tempDirectory();
  const { log, lines } = capturedLog();

  const monitor = await startIncidentMonitoring(
    watch({ ...common, source: sentry }),
    directory,
    log,
    {
      fetch: send(() => sentryResponse("1", Date.now() - 2000)),
      env: { SENTRY_TOKEN: "synthetic-sentry-key" },
    },
  );

  try {
    await monitor.poll(signal());
  } finally {
    monitor.close();
  }

  expect(existsSync(join(directory, "incident-monitoring.sqlite"))).toBe(false);
  expect(lines.some((line) => line.includes('"matched":1'))).toBe(true);
});

test("dispatch mode requires the same enabled fleet offers and Subspace API", () => {
  expect(() =>
    watch({ ...common, mode: "dispatch", source: sentry, subspace }),
  ).toThrow();
});

const resource =
  "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/example-group/providers/Microsoft.Insights/components/website";

const uuid = "00000000-0000-4000-8000-000000000001";
const threshold = 10;

const series = [
  ["2026-11-29T12:00:00Z", 2],
  ["2026-11-29T12:05:00Z", 11],
  ["2026-11-29T12:10:00Z", 15],
] as const;

test("Application Insights authenticates with Entra and detects the onset of an AppRequests 5xx burst", async () => {
  let grants = 0;

  const source = await createSource(
    watch({
      ...common,
      source: {
        type: "application-insights",
        applicationResourceId: resource,
        tenantId: uuid,
        workspaceId: uuid,
        clientId: uuid,
        clientSecretEnv: "AZURE_QUERY_SECRET",
        failureThreshold: threshold,
      },
    }),
    {
      environment: "production",
      service: "website",
      env: { AZURE_QUERY_SECRET: "synthetic-azure-secret" },
      fetch: send((url, init) => {
        if (url.hostname === "login.microsoftonline.com") {
          grants += 1;
          expect(String(init?.body)).toContain("api.loganalytics.io");

          return Response.json({
            access_token: "synthetic-access-token",
            expires_in: 3600,
          });
        }

        expect(url.hostname).toBe("api.loganalytics.azure.com");
        expect(String(init?.body)).toContain(resource);
        expect(String(init?.body)).toContain("500 .. 599");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer synthetic-access-token",
        );

        return Response.json({
          tables: [{ name: "PrimaryResult", rows: series }],
        });
      }),
    },
  );

  const window = { from: timestamp - 900_000, to: timestamp };
  const first = await Array.fromAsync(source(window, signal()));
  const second = await Array.fromAsync(source(window, signal()));

  expect(grants).toBe(1);
  expect(first).toEqual(second);
  expect(first).toMatchObject([
    { count: 11, reference: "HTTP-5xx", firstSeen: Date.parse(series[1][0]) },
  ]);
});

test("Supabase queries unified ClickHouse logs and emits one finding per threshold crossing", async () => {
  const projectRef = "abcdefghijklmnopqrst";

  const source = await createSource(
    watch({
      ...common,
      source: {
        type: "supabase",
        projectRef,
        tokenEnv: "SUPABASE_LOGS_TOKEN",
        failureThreshold: threshold,
      },
    }),
    {
      environment: "production",
      service: "website",
      env: { SUPABASE_LOGS_TOKEN: "synthetic-supabase-token" },
      fetch: send((url, init) => {
        expect(url.pathname).toBe(
          `/v1/projects/${projectRef}/analytics/endpoints/logs`,
        );
        expect(url.searchParams.get("sql")).toContain(
          "log_attributes['response.status_code']",
        );
        expect(url.searchParams.get("iso_timestamp_end")).toBe(
          "2026-11-29T12:15:00.000Z",
        );
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer synthetic-supabase-token",
        );

        return Response.json({
          result: series.map(([time, count]) => ({
            bucket: Date.parse(time) / 1000,
            failures: String(count),
          })),
          error: null,
        });
      }),
    },
  );

  const findings = await Array.fromAsync(
    source({ from: timestamp - 900_000, to: timestamp }, signal()),
  );

  expect(findings).toMatchObject([
    { count: 11, reference: "HTTP-5xx", firstSeen: Date.parse(series[1][0]) },
  ]);
});

test("Datadog reads a 5xx timeseries for the configured service, env and index", async () => {
  const source = await createSource(
    watch({
      ...common,
      source: {
        type: "datadog",
        site: "datadoghq.eu",
        index: "example-index",
        tokenEnv: "DATADOG_TOKEN",
        failureThreshold: threshold,
      },
    }),
    {
      environment: "production",
      service: "website",
      env: { DATADOG_TOKEN: "synthetic-datadog-token" },
      fetch: send((url, init) => {
        expect(url.href).toBe(
          "https://api.datadoghq.eu/api/v2/logs/analytics/aggregate",
        );
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer synthetic-datadog-token",
        );
        expect(JSON.parse(String(init?.body))).toMatchObject({
          compute: [
            { aggregation: "count", interval: "5m", type: "timeseries" },
          ],
          filter: {
            query:
              'service:"website" env:"production" @http.status_code:[500 TO 599]',
            indexes: ["example-index"],
          },
        });

        return Response.json({
          data: {
            buckets: [
              {
                computes: {
                  c0: series.map(([time, value]) => ({ time, value })),
                },
              },
            ],
          },
          meta: { status: "done" },
        });
      }),
    },
  );

  const findings = await Array.fromAsync(
    source({ from: timestamp - 900_000, to: timestamp }, signal()),
  );

  expect(findings).toMatchObject([
    {
      count: 11,
      url: "https://app.datadoghq.eu/logs",
      firstSeen: Date.parse(series[1][0]),
    },
  ]);
});

test("a trusted module can publish the same findings without a built-in adapter", async () => {
  const directory = await tempDirectory();
  const path = join(directory, "monitor.ts");
  await Bun.write(
    path,
    `
    export function createMonitoringSource(options) {
      return async function* ({to}, signal) {
        signal.throwIfAborted();
        yield {
          key: options.key, reference: "HTTP-5xx", severity: "error",
          firstSeen: to - 1000, lastSeen: to, count: 12,
          url: "https://monitor.example.com/logs",
        };
      };
    }
  `,
  );

  const source = await createSource(
    watch({
      ...common,
      source: { type: "module", path, options: { key: "stable-group" } },
    }),
    { environment: "production", service: "website", env: {}, fetch },
  );

  expect(
    await Array.fromAsync(
      source({ from: timestamp - 900_000, to: timestamp }, signal()),
    ),
  ).toMatchObject([{ key: "stable-group", count: 12 }]);
});
