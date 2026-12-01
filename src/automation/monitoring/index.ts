import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import type { Logger } from "pino";
import type { IncidentMonitoringConfig } from "../../config/settings-schema";
import { createSource } from "./source";
import { type MonitoringFinding, findingSchema } from "./model";
import { ProviderPollError } from "./http";

export type MonitoringIssue = {
  idempotencyKey: string;
  title: string;
  summary: string;
  description: string;
  readyForAgents: boolean;
};

type WriteIssue = (
  issue: MonitoringIssue,
  signal: AbortSignal,
) => Promise<400 | 422 | null>;

type IssueWriter = {
  parentId: string;
  submit: WriteIssue;
};

type PollOptions = {
  config: IncidentMonitoringConfig;
  dataDirectory: string;
  log: Logger;
  prepareWrite?: (signal: AbortSignal) => Promise<IssueWriter>;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

const initialLookbackMs = 15 * 60_000;
const writeBudget = 10;

const findingFromJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(findingSchema),
);

const hashKey = (parts: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function sourceIdentity({ id, source }: IncidentMonitoringConfig) {
  switch (source.type) {
    case "sentry":
      return [source.type, source.region, source.organization, source.project];
    case "application-insights":
      return [source.type, source.workspaceId, source.applicationResourceId];
    case "supabase":
      return [source.type, source.projectRef];
    case "datadog":
      return [source.type, source.site, source.tokenEnv, source.index ?? ""];
    case "module":
      return [source.type, id, source.path];
  }
}

function fileIssue(
  { config }: PollOptions,
  finding: MonitoringFinding,
  idempotencyKey: string,
  readyForAgents: boolean,
): MonitoringIssue {
  const title = `[${config.environment}] ${config.service}: ${finding.reference}`;
  const summary = `Investigate a ${finding.severity} finding for ${config.service} in ${config.environment}.`;

  const description = [
    "Investigate this production finding. Record the diagnosis and test results. If a code change is appropriate, open a PR through the normal project workflow.",
    "",
    `- Provider: ${config.source.type}`,
    `- Finding: [${finding.reference}](<${finding.url}>)`,
    `- First seen: ${new Date(finding.firstSeen).toISOString()}`,
    `- Last seen: ${new Date(finding.lastSeen).toISOString()}`,
    ...(finding.count === undefined
      ? []
      : [`- Provider count: ${finding.count}`]),
  ].join("\n");

  return { idempotencyKey, title, summary, description, readyForAgents };
}

/** The optional writer is wired by the gateway. Observe mode can run standalone. */
export async function openIncidentMonitoring(options: PollOptions) {
  const { config, log } = options;
  const now = options.now ?? Date.now;

  const source = await createSource(config, {
    service: config.service,
    environment: config.environment,
    fetch: options.fetch ?? fetch,
    env: options.env ?? process.env,
  });

  const { subspace } = config;

  const prepareWrite =
    config.mode === "observe" ? undefined : options.prepareWrite;

  if (config.mode !== "observe" && (!subspace || !prepareWrite)) {
    throw new Error("Incident monitoring is missing its Subspace writer");
  }

  const db =
    prepareWrite && subspace
      ? new Database(
          join(options.dataDirectory, "incident-monitoring.sqlite"),
          { create: true, strict: true },
        )
      : undefined;

  const sourceScope = sourceIdentity(config);

  const destination = subspace
    ? hashKey([
        config.id,
        subspace.fleet,
        subspace.projectId,
        subspace.tracker,
        config.service,
        config.environment,
        ...sourceScope,
        "socketPath" in subspace.api
          ? subspace.api.socketPath
          : subspace.api.baseUrl,
      ])
    : "";

  const write = db && prepareWrite;

  try {
    db?.run(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS incident_destinations (
        destination TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS incident_findings (
        destination TEXT NOT NULL,
        key TEXT NOT NULL,
        finding TEXT,
        ready INTEGER NOT NULL,
        PRIMARY KEY (destination, key)
      );
    `);
  } catch (error) {
    db?.close();
    throw error;
  }

  const enqueue = db?.query(
    "INSERT OR IGNORE INTO incident_findings (destination, key, finding, ready) VALUES (?, ?, ?, ?)",
  );

  const pending = db?.query<
    { key: string; finding: string; ready: number },
    [string, number]
  >(
    "SELECT key, finding, ready FROM incident_findings WHERE destination = ? AND finding IS NOT NULL ORDER BY rowid LIMIT ?",
  );

  const markFiled = db?.query(
    "UPDATE incident_findings SET finding = NULL WHERE destination = ? AND key = ?",
  );

  const bindTracker = db?.query(
    "INSERT OR IGNORE INTO incident_destinations (destination, parent_id) VALUES (?, ?)",
  );

  const boundTracker = db?.query<{ parent_id: string }, [string]>(
    "SELECT parent_id FROM incident_destinations WHERE destination = ?",
  );

  const rotate = db?.query(
    "UPDATE incident_findings SET rowid = (SELECT MAX(rowid) + 1 FROM incident_findings) WHERE destination = ? AND key = ?",
  );

  let sourceFailed = false;
  let sinkFailed = false;
  let nextScanAt = 0;
  const interval = config.pollIntervalSeconds * 1000;

  async function poll(signal: AbortSignal) {
    const to = now();

    if (to >= nextScanAt) {
      nextScanAt = to + interval;

      try {
        let matched = 0;

        for await (const finding of source(
          { from: to - initialLookbackMs, to },
          signal,
        )) {
          signal.throwIfAborted();

          const key = hashKey([
            subspace?.projectId ?? "",
            ...sourceScope,
            config.service,
            config.environment,
            finding.key,
          ]);

          if (matched >= 500) {
            throw new Error("Monitoring source exceeded the finding limit");
          }

          enqueue?.run(
            destination,
            key,
            JSON.stringify(finding),
            Number(config.mode === "dispatch"),
          );
          matched += 1;
        }

        if (config.mode === "observe" && matched) {
          log.info({ matched }, "Incident monitoring found matching groups");
        }

        if (sourceFailed) {
          log.info("Incident monitoring source recovered");
          sourceFailed = false;
        }
      } catch (error) {
        signal.throwIfAborted();

        const status =
          error instanceof ProviderPollError ? error.status : undefined;

        const retryAfter =
          error instanceof ProviderPollError ? error.retryAfterMs : undefined;

        nextScanAt =
          to + Math.max(interval, Math.min(retryAfter ?? 0, 3_600_000));

        if (!sourceFailed) {
          log.warn(
            { status },
            "Incident monitoring could not read its provider",
          );
          sourceFailed = true;
        }
      }
    }

    if (write && pending && markFiled) {
      try {
        const rows = pending.all(destination, writeBudget);

        if (rows.length === 0) {
          return;
        }

        const { parentId, submit } = await write(signal);

        bindTracker?.run(destination, parentId);

        if (boundTracker?.get(destination)?.parent_id !== parentId) {
          throw new Error("Incident monitoring tracker changed");
        }

        for (const row of rows) {
          signal.throwIfAborted();

          const issue = fileIssue(
            options,
            findingFromJson(row.finding),
            `monitoring:${hashKey([parentId, row.key])}`,
            config.mode === "dispatch" && row.ready === 1,
          );

          const rejected = await submit(issue, signal);

          if (rejected) {
            rotate?.run(destination, row.key);
            log.warn(
              { status: rejected },
              "Subspace rejected a monitoring issue; the finding remains queued",
            );
            continue;
          }

          markFiled.run(destination, row.key);
        }

        if (sinkFailed) {
          log.info("Incident monitoring issue filing recovered");
          sinkFailed = false;
        }
      } catch {
        signal.throwIfAborted();

        if (!sinkFailed) {
          log.warn(
            "Incident monitoring could not file an issue; the finding will be retried",
          );
          sinkFailed = true;
        }
      }
    }
  }

  return {
    poll,
    async run(signal: AbortSignal) {
      try {
        while (!signal.aborted) {
          await poll(signal);
          await delay(interval, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) {
          throw error;
        }
      }
    },
    close: () => db?.close(),
  };
}
