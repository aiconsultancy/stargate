import {
  type BackendFailureKind,
  connectionFailure,
  statusKind,
} from "../../shared/request-failure";
import type { IrcMessage } from "./protocol";

/** Private Chief Engineer round trip: `ask,<nonce>` in, `<verdict>,<nonce>,<reason>` out. */
export const engineerProbeTag = "+stargate/engineer-probe";

export const engineerProbeReasons = [
  "ok",
  "quota",
  "auth",
  "timeout",
  "provider",
  "network",
  "busy",
  "unsupported",
  "unreached",
  "model",
  "nonce",
] as const;

export type EngineerProbeReason = (typeof engineerProbeReasons)[number];

export type EngineerProbeVerdict = "ok" | "unknown" | "failed";

export type EngineerProbeResult = {
  verdict: EngineerProbeVerdict;
  reason: EngineerProbeReason;
};

/** Rejected credentials are inconclusive about the round trip (one switch). */
export const authVerdict: EngineerProbeVerdict = "unknown";

const maxAgeMs = 30_000;
const replayMs = 10 * 60_000;
const probeTimeoutMs = 20_000;

export function probeNonce(message: IrcMessage) {
  return /^ask,([0-9a-f]{32})$/u.exec(
    message.tags.get(engineerProbeTag) ?? "",
  )?.[1];
}

export function probeReply(nonce: string, result: EngineerProbeResult) {
  return `${result.verdict},${nonce},${result.reason}`;
}

/** Maps a thrown generation error to a fixed result; never reads its text. */
export function classifyProbeFailure(error: unknown): EngineerProbeResult {
  // OpenCode's promise client throws ClientError("Transport", {cause}) when
  // Fetch fails, so a refused connection here is the gateway's own server.
  if (connectionFailure(error) === "unreached") {
    return { verdict: "failed", reason: "unreached" };
  }

  const kind = failureKind(error);

  if (kind === "model") {
    return { verdict: "failed", reason: "model" };
  }

  if (kind === "auth") {
    return { verdict: authVerdict, reason: "auth" };
  }

  return {
    verdict: "unknown",
    reason: kind === undefined || kind === "crash" ? "provider" : kind,
  };
}

function failureKind(error: unknown): BackendFailureKind | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  if (error.name === "AbortError" || error.name === "TimeoutError") {
    return "timeout";
  }

  // UnexpectedStatus carries {status} as its cause; declared statuses throw
  // The server's error body assigned onto an Error, named by its `_tag`.
  const data = "data" in error ? error.data : undefined;

  const status = [error.cause, error, data]
    .map((value) => statusOf(value))
    .find((value) => value !== undefined);

  if (status !== undefined) {
    return statusKind(status);
  }

  if ("reason" in error && error.reason === "Transport") {
    return "network";
  }

  const patterns: [RegExp, BackendFailureKind][] = [
    [/rate|quota|limit|billing/i, "quota"],
    [/auth|credential|forbidden/i, "auth"],
    [/timeout/i, "timeout"],
    [/connect|network|unreachable/i, "network"],
    [/model/i, "model"],
  ];

  return patterns.find(([pattern]) => pattern.test(error.name))?.[1];
}

function statusOf(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  const status =
    "status" in value
      ? value.status
      : "statusCode" in value
        ? value.statusCode
        : undefined;

  return typeof status === "number" ? status : undefined;
}

/** One tools-off, session-free generation that must echo the nonce. */
export async function engineerProbe(
  nonce: string,
  generate:
    | ((prompt: string, signal: AbortSignal) => Promise<string>)
    | undefined,
  atCutoff: () => boolean,
  signal: AbortSignal,
): Promise<EngineerProbeResult> {
  if (!generate) {
    return { verdict: "unknown", reason: "unsupported" };
  }

  if (atCutoff()) {
    return { verdict: "unknown", reason: "quota" };
  }

  try {
    const text = await generate(
      `Reply with exactly this token: ${nonce}`,
      AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
    );

    return text.includes(nonce)
      ? { verdict: "ok", reason: "ok" }
      : { verdict: "unknown", reason: "nonce" };
  } catch (error) {
    return classifyProbeFailure(error);
  }
}

/** Per-registration admission: freshness, replay, one in flight, interval. */
export class EngineerProbeGate {
  private readonly answered = new Map<string, number>();
  private inFlight = false;
  private last = -Infinity;

  public constructor(private readonly now: () => number = Date.now) {}

  /** `ignore`: drop silently; `busy`: answer busy without a model call. */
  public admit(
    nonce: string,
    time: string | undefined,
    minIntervalSeconds: number,
  ): "run" | "busy" | "ignore" {
    const now = this.now();
    const at = time === undefined ? Number.NaN : Date.parse(time);

    for (const [seen, when] of this.answered) {
      if (when <= now - replayMs) {
        this.answered.delete(seen);
      }
    }

    if (
      !Number.isFinite(at) ||
      Math.abs(now - at) >= maxAgeMs ||
      this.answered.has(nonce)
    ) {
      return "ignore";
    }

    this.answered.set(nonce, now);

    if (this.inFlight || now - this.last < minIntervalSeconds * 1000) {
      return "busy";
    }

    this.inFlight = true;
    this.last = now;

    return "run";
  }

  public done() {
    this.inFlight = false;
  }
}
