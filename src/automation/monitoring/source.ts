import { pathToFileURL } from "node:url";
import { Result, Schema } from "effect";
import type { IncidentMonitoringConfig } from "../../config/settings-schema";
import {
  type MonitoringContext,
  type MonitoringSource,
  type MonitoringWindow,
  findingSchema,
} from "./model";
import { datadogSource } from "./datadog";
import { applicationInsightsSource } from "./application-insights";
import { supabaseSource } from "./supabase";
import { sentrySource } from "./sentry";

const factorySchema = Schema.Struct({
  createMonitoringSource: Schema.Unknown,
});

const decodeFinding = Schema.decodeUnknownResult(findingSchema);

function callable<Args extends unknown[]>(
  value: unknown,
): value is (...args: Args) => unknown {
  return typeof value === "function";
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === "function"
  );
}

export async function createSource(
  config: IncidentMonitoringConfig,
  context: MonitoringContext,
): Promise<MonitoringSource> {
  if (config.source.type === "sentry") {
    return sentrySource(config.source, context);
  }

  if (config.source.type === "application-insights") {
    return applicationInsightsSource(config.source, context);
  }

  if (config.source.type === "supabase") {
    return supabaseSource(config.source, context);
  }

  if (config.source.type === "datadog") {
    return datadogSource(config.source, context);
  }

  const { path, options } = config.source;
  const module: unknown = await import(pathToFileURL(path).href);
  const decoded = Schema.decodeUnknownResult(factorySchema)(module);

  if (
    Result.isFailure(decoded) ||
    !callable<[unknown, MonitoringContext]>(
      decoded.success.createMonitoringSource,
    )
  ) {
    throw new Error("Monitoring module must export createMonitoringSource");
  }

  const source = await decoded.success.createMonitoringSource(options, context);

  if (!callable<[MonitoringWindow, AbortSignal]>(source)) {
    throw new Error("Monitoring module must return a source function");
  }

  return async function* (window, signal) {
    const values = source(window, signal);

    if (!isAsyncIterable(values)) {
      throw new Error("Monitoring source must return an async iterable");
    }

    for await (const value of values) {
      const finding = decodeFinding(value);

      if (Result.isFailure(finding)) {
        throw new Error("Monitoring source returned an invalid finding");
      }

      const link = new URL(finding.success.url);

      if (link.search || link.hash) {
        throw new Error(
          "Monitoring module links must omit query strings and fragments",
        );
      }

      yield finding.success;
    }
  };
}
