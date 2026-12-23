import type { Logger } from "pino";
import {
  BackendFailure,
  connectionFailure,
} from "../../shared/request-failure";
import type { IrcClient } from "./client";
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

/** The officer's side of a probe, bound by the runtime once its backend exists. */
export type EngineerProbeBackend = {
  /** Tools-off, session-free generation; absent when the backend has none. */
  generate:
    | ((prompt: string, signal: AbortSignal) => Promise<string>)
    | undefined;
  /** True while the usage guard pauses this officer's provider. */
  blocked: (signal: AbortSignal) => Promise<boolean>;
};

export type EngineerProbeSettings = {
  account: string;
  minIntervalSeconds: number;
};

/** A request's `time` tag must be younger than this. */
const maxAgeMs = 30_000;

/** A nonce from an accepted request is refused again for this long. */
export const replayMs = 10 * 60_000;

/** The one limit on a probe's model call. */
const probeTimeoutMs = 20_000;

/** Busy answers per interval; later requests in it get no answer. */
const maxBusy = 3;

/** Remembered nonces; beyond this, requests get no answer until some expire. */
const maxNonces = 256;

const unknown = (reason: EngineerProbeReason): EngineerProbeResult => ({
  verdict: "unknown",
  reason,
});

const failed = (reason: EngineerProbeReason): EngineerProbeResult => ({
  verdict: "failed",
  reason,
});

export function probeNonce(message: IrcMessage) {
  return /^ask,([0-9a-f]{32})$/u.exec(
    message.tags.get(engineerProbeTag) ?? "",
  )?.[1];
}

export function probeReply(nonce: string, result: EngineerProbeResult) {
  return `${result.verdict},${nonce},${result.reason}`;
}

/**
 * Maps a thrown generation error to a fixed result; never reads its text.
 * Only a typed backend model failure is definitive (`failed,model`).
 */
export function classifyProbeFailure(error: unknown): EngineerProbeResult {
  // OpenCode's client throws ClientError("Transport", {cause}) when fetch
  // Fails, so a refused connection is the gateway's own OpenCode server.
  const connection = connectionFailure(error);

  if (connection === "unreached") {
    return failed("unreached");
  }

  if (error instanceof BackendFailure) {
    if (error.kind === "model") {
      return failed("model");
    }

    if (error.kind === "auth") {
      return { verdict: authVerdict, reason: "auth" };
    }

    return unknown(error.kind === "crash" ? "provider" : error.kind);
  }

  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    return unknown("timeout");
  }

  return unknown(connection === "lost" ? "network" : "provider");
}

/** One tools-off, session-free generation that must echo the nonce. */
export async function engineerProbe(
  nonce: string,
  backend: EngineerProbeBackend,
  signal: AbortSignal,
): Promise<EngineerProbeResult> {
  const { generate } = backend;

  if (!generate) {
    return unknown("unsupported");
  }

  // An unreadable usage policy also withholds the model call.
  if (await backend.blocked(signal).catch(() => true)) {
    return unknown("quota");
  }

  try {
    const text = await generate(
      `Reply with exactly this token: ${nonce}`,
      signal,
    );

    return text.includes(nonce)
      ? { verdict: "ok", reason: "ok" }
      : unknown("nonce");
  } catch (error) {
    return classifyProbeFailure(error);
  }
}

type ProbeClient = Pick<
  IrcClient,
  "fold" | "nick" | "verifiedNick" | "holds" | "send"
>;

/**
 * Owns one captain connection's probe answers: which messages are probes,
 * admission (freshness, replay, one in flight, interval, bounded busy) and
 * the private reply. A claimed message never becomes a turn, a mirrored
 * message or activity.
 */
export class EngineerProbeResponder {
  private readonly seen = new Map<string, number>();
  private backend: EngineerProbeBackend | undefined;
  private running = false;
  private last = -Infinity;
  private busy = 0;

  public constructor(
    private readonly client: ProbeClient,
    /** Current settings; a reload changes them, absent turns probes off. */
    private readonly settings: () => EngineerProbeSettings | undefined,
    /** Aborted when the connection is detached or the ship closes. */
    private readonly lifetime: AbortSignal,
    private readonly log: Pick<Logger, "warn">,
    private readonly now: () => number = Date.now,
  ) {}

  public bind(backend: EngineerProbeBackend) {
    this.backend = backend;
  }

  /** A private probe TAGMSG to this officer while probes are on. */
  public claims(message: IrcMessage) {
    return (
      this.settings() !== undefined &&
      message.command === "TAGMSG" &&
      message.tags.has(engineerProbeTag) &&
      this.client.fold(message.params[0] ?? "") ===
        this.client.fold(this.client.nick)
    );
  }

  public receive(message: IrcMessage) {
    const settings = this.settings();
    const account = message.tags.get("account");
    const nonce = probeNonce(message);

    if (
      !settings ||
      this.lifetime.aborted ||
      !this.claims(message) ||
      !account ||
      !nonce ||
      this.client.fold(account) !== this.client.fold(settings.account)
    ) {
      return;
    }

    const admission = this.admit(
      nonce,
      message.tags.get("time"),
      settings.minIntervalSeconds,
    );

    if (admission !== "ignore") {
      void this.answer(account, nonce, admission === "run").catch(() => {
        this.log.warn("Engineer probe reply was not delivered");
      });
    }
  }

  private admit(nonce: string, time: string | undefined, interval: number) {
    const now = this.now();
    const at = time === undefined ? Number.NaN : Date.parse(time);

    for (const [value, when] of this.seen) {
      if (when <= now - replayMs) {
        this.seen.delete(value);
      }
    }

    if (
      !Number.isFinite(at) ||
      Math.abs(now - at) >= maxAgeMs ||
      this.seen.has(nonce) ||
      this.seen.size >= maxNonces
    ) {
      return "ignore";
    }

    this.seen.set(nonce, now);

    if (this.running || now - this.last < interval * 1000) {
      return this.busy++ < maxBusy ? "busy" : "ignore";
    }

    this.running = true;
    this.last = now;
    this.busy = 0;

    return "run";
  }

  private async answer(account: string, nonce: string, run: boolean) {
    let result = unknown("busy");

    if (run) {
      try {
        result = await engineerProbe(
          nonce,
          this.backend ?? {
            generate: undefined,
            blocked: () => Promise.resolve(false),
          },
          AbortSignal.any([this.lifetime, AbortSignal.timeout(probeTimeoutMs)]),
        );
      } finally {
        this.running = false;
      }
    }

    if (this.lifetime.aborted) {
      return;
    }

    const nick = await this.client.verifiedNick(account);

    await this.client.send(
      "TAGMSG",
      [nick],
      { [engineerProbeTag]: probeReply(nonce, result) },
      () => !this.lifetime.aborted && this.client.holds(account, nick),
    );
  }
}
