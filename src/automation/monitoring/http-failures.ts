import type { MonitoringFinding, MonitoringWindow } from "./model";

const bucketMs = 5 * 60_000;
const ingestionDelayMs = 2 * 60_000;

export function failureWindow({
  from,
  to,
}: MonitoringWindow): MonitoringWindow {
  return {
    from:
      Math.floor((from - ingestionDelayMs) / bucketMs) * bucketMs - bucketMs,
    to: Math.floor((to - ingestionDelayMs) / bucketMs) * bucketMs,
  };
}

export function* failureFindings(
  window: MonitoringWindow,
  buckets: ReadonlyMap<number, number>,
  threshold: number,
  key: string,
  url: string,
): Iterable<MonitoringFinding> {
  for (
    let start = window.from + bucketMs;
    start < window.to;
    start += bucketMs
  ) {
    const count = buckets.get(start) ?? 0;
    const previous = buckets.get(start - bucketMs) ?? 0;

    if (count >= threshold && previous < threshold) {
      yield {
        key: `${key}:http-5xx:${start}`,
        reference: "HTTP-5xx",
        severity: "error",
        firstSeen: start,
        lastSeen: start + bucketMs,
        count,
        url,
      };
    }
  }
}
