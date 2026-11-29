# Incident monitoring

Configure one or more watches in `incidentMonitoring` to check production
telemetry. With the section absent, Stargate makes no monitoring requests.
Each watch selects its own source, service, environment and delivery mode.

| Mode                | What Stargate does                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `observe` (default) | Queries the provider and logs the number of matches. Requires no Subspace API or queue.                                            |
| `file-only`         | Files one issue per finding under an existing Subspace tracker. The issue is unassigned and ready for manual triage.               |
| `dispatch`          | Files new issues with **Ready for agents** set. The existing [rear admiral dispatcher](agent-dispatch.md) offers them to captains. |

## Configure watches

This is an excerpt for an already configured Stargate gateway. Each watch ID
must be unique. A change takes effect after restarting the gateway.

```json
{
  "incidentMonitoring": [
    {
      "id": "website-sentry",
      "mode": "file-only",
      "service": "website",
      "environment": "production",
      "pollIntervalSeconds": 120,
      "source": {
        "type": "sentry",
        "organization": "example-org",
        "project": "example-web",
        "region": "us",
        "tokenEnv": "STARGATE_MONITOR_SENTRY_TOKEN"
      },
      "subspace": {
        "fleet": "example-fleet",
        "projectId": "00000000-0000-4000-8000-000000000001",
        "tracker": "WEB-1",
        "api": { "socketPath": "/run/example/rear-admiral/api.sock" }
      }
    }
  ]
}
```

For `observe`, omit the `subspace` object. Filing requires an active tracker in
the listed project, the fleet rear admiral's credential, and a Subspace API
supporting `POST /api/v1/issues/idempotent`. The `api` object accepts the same
signing socket or HTTPS bearer configuration as agent dispatch. For
`dispatch`, enable Ready for agents offers under `agentDispatch` with the
same connection and fleet, and use a project owned by that fleet.

Start with one watch in `file-only`. Repeat the same finding and check for a
single child issue before switching that watch to `dispatch`. Changing the
mode applies to new findings. Existing file-only issues can be marked ready
manually. To disable a watch, remove it from the array.

## Sources

Every query reads a recent window of approximately 15 minutes, with overlap
between polls. The default poll interval is 120 seconds and can be set to 30
through 900 seconds. Each watch processes up to ten queued issue writes per
poll. The private SQLite queue preserves known findings and pending writes
across restarts. A gap longer than the lookback can miss new findings.
Provider credentials come from the gateway environment or credential
companion.
To monitor another Datadog account, use a separate watch and credential
environment variable. A watch's queued findings stay with its configured
source and tracker.

**Sentry.** Use a bearer token with `event:read` for the chosen organisation
and project. Select the organisation's `us` or `de` data region, and set
`environment` to its Sentry environment name. The pilot files one issue per
new unresolved error group. It reads up to five pages of 100 groups per poll.

**Application Insights.** Set the source fields below and grant the Entra
application time-limited read access to the required Log Analytics data.
Stargate queries workspace-based `AppRequests` for that single Application
Insights resource. `clientSecretEnv` refers to a client secret for the Entra
application.

```json
{
  "type": "application-insights",
  "workspaceId": "00000000-0000-4000-8000-000000000001",
  "applicationResourceId": "/subscriptions/00000000-0000-4000-8000-000000000002/resourceGroups/example-rg/providers/Microsoft.Insights/components/example-web",
  "tenantId": "00000000-0000-4000-8000-000000000003",
  "clientId": "00000000-0000-4000-8000-000000000004",
  "clientSecretEnv": "STARGATE_MONITOR_AZURE_CLIENT_SECRET",
  "failureThreshold": 10
}
```

**Supabase.** Provide a Management API credential scoped to the target
project with `analytics_logs_read` (fine-grained token) or `analytics:read`
(OAuth). Stargate reads API gateway `edge_logs` through the unified
ClickHouse logs endpoint.

```json
{
  "type": "supabase",
  "projectRef": "abcdefghijklmnopqrst",
  "tokenEnv": "STARGATE_MONITOR_SUPABASE_TOKEN",
  "failureThreshold": 10
}
```

**Datadog.** Use a Service Access Token with `logs_read_data` and access to
the selected log index. The watch queries the Datadog site's Logs Analytics
API, filtering on the watch's service and environment tags. Set
`statusAttribute` if your logs use a different numeric status field.

```json
{
  "type": "datadog",
  "site": "datadoghq.eu",
  "tokenEnv": "STARGATE_MONITOR_DATADOG_TOKEN",
  "index": "main",
  "failureThreshold": 10
}
```

The HTTP failure adapters use `failureThreshold` 10 by default. They count
5xx responses in complete five-minute windows and allow two minutes for log
ingestion. A window at or above the threshold starts a finding when the
previous window is below it. Each watch should target a resource or project
whose telemetry already matches its labelled environment.

## Supply a trusted local source

Use `"source": { "type": "module", "path": "/opt/example/monitor.ts",
"options": {} }` for a provider without a built-in adapter. The configured
module executes with Stargate's privileges. Keep its directory under the
operator's control and credentials in environment references. Its named
`createMonitoringSource(options, context)` export returns an async-generator
function. It may also return that function asynchronously.

The context supplies `service`, `environment`, `fetch`, and `env`.
The generator receives `{ from, to }` as epoch milliseconds and an
`AbortSignal` that it should pass to its requests. Yield objects with
a stable `key`, a short identifier `reference`, `firstSeen` and
`lastSeen` in epoch milliseconds, `severity` (`fatal`, `error`, `warning`,
`info`, or `unknown`), an HTTPS source `url`, and an optional numeric
`count`. Keep the same key for retries and use a new key for a new episode.
Identifiers may include only ASCII letters, digits, underscores, dots and
hyphens. Keys may also contain colons. The issue template includes timestamps,
counts and the source link. Use URLs without query strings, fragments,
credentials or customer data.
