import type { Logger } from "pino";
import {
  BackendFailure,
  connectionFailure,
} from "../../shared/request-failure";
import { ModelOutOfReach, type ModelRef } from "../../backends/backend";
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
  /**
   * `AgentBackend.probeModel` and `generateEcho`, present together or not at
   * all. Absent: the backend cannot probe, so the answer is `unsupported`
   * without a model call.
   */
  probe:
    | {
        model: (signal: AbortSignal) => Promise<ModelRef | undefined>;
        echo: (
          prompt: string,
          expected: string,
          model: ModelRef,
          signal: AbortSignal,
        ) => Promise<boolean>;
      }
    | undefined;
  /** True while the usage guard pauses this model's provider. */
  blocked: (model: ModelRef) => Promise<boolean>;
};

/**
 * The fixed probe prompt. It names no credential keyword and has no
 * `name: value` shape, and the nonce check runs on the raw reply inside the
 * adapter, so credential redaction can never remove the nonce.
 */
export const probePrompt = (nonce: string) =>
  `Repeat this exact string and nothing else ${nonce}`;

export type EngineerProbeSettings = {
  account: string;
  minIntervalSeconds: number;
};

/**
 * A request's server `time` tag must be within this of now. A request without
 * one (a server without `server-time`) is treated as stale: no answer.
 */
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
 * Definitive: a typed backend model failure (`failed,model`) and no
 * connection at all to the gateway's own OpenCode server (`failed,unreached`:
 * refused, unresolvable or unroutable). Everything else is inconclusive.
 */
export function classifyProbeFailure(
  error: unknown,
  signal: AbortSignal,
): EngineerProbeResult {
  // OpenCode's client wraps every failed fetch, an aborted one included, in
  // ClientError("Transport", {cause}); the signal tells a deadline apart.
  if (signal.aborted) {
    return unknown("timeout");
  }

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

  return unknown(connection === "lost" ? "network" : "provider");
}

/** Why a probe answered `unsupported`; each is logged once per connection. */
export const unsupportedWarnings = {
  backend: "Engineer probe: this backend cannot generate without a session",
  model: "Engineer probe: no model resolves for this officer",
  reach:
    "Engineer probe: the officer's model is listed only at its OpenCode directory, which the stateless probe cannot reach",
} as const;

type Outcome = {
  result: EngineerProbeResult;
  unsupported?: keyof typeof unsupportedWarnings;
};

const unsupported = (cause: keyof typeof unsupportedWarnings): Outcome => ({
  result: unknown("unsupported"),
  unsupported: cause,
});

async function probeOutcome(
  nonce: string,
  backend: EngineerProbeBackend,
  signal: AbortSignal,
): Promise<Outcome> {
  const { probe } = backend;

  if (!probe) {
    return unsupported("backend");
  }

  let model: ModelRef | undefined;

  try {
    model = await probe.model(signal);
  } catch (error) {
    // Reading the model never proves the model missing.
    const result = classifyProbeFailure(error, signal);

    return {
      result: result.reason === "model" ? unknown("provider") : result,
    };
  }

  if (!model) {
    return unsupported("model");
  }

  // An unreadable usage policy also withholds the model call.
  if (await backend.blocked(model).catch(() => true)) {
    return { result: unknown("quota") };
  }

  try {
    return {
      result: (await probe.echo(probePrompt(nonce), nonce, model, signal))
        ? { verdict: "ok", reason: "ok" }
        : unknown("nonce"),
    };
  } catch (error) {
    return error instanceof ModelOutOfReach
      ? unsupported("reach")
      : { result: classifyProbeFailure(error, signal) };
  }
}

/** One tools-off, session-free generation that must echo the nonce. */
export async function engineerProbe(
  nonce: string,
  backend: EngineerProbeBackend,
  signal: AbortSignal,
): Promise<EngineerProbeResult> {
  return (await probeOutcome(nonce, backend, signal)).result;
}

type ProbeClient = Pick<
  IrcClient,
  "fold" | "nick" | "verifiedNick" | "recipientGuard" | "tagmsg"
>;

/**
 * Owns one captain connection's probe answers: which messages are probes,
 * admission (freshness, replay, one in flight, interval, bounded busy) and
 * the private reply. A claimed message never becomes a turn, a mirrored
 * message or activity. Until the runtime binds a backend it answers nothing.
 */
export class EngineerProbeResponder {
  private readonly seen = new Map<string, number>();
  private backend: EngineerProbeBackend | undefined;
  private running = false;
  private readonly warned = new Set<string>();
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

  private warnOnce(message: string) {
    if (!this.warned.has(message)) {
      this.warned.add(message);
      this.log.warn(message);
    }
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

    const time = message.tags.get("time");

    if (time === undefined) {
      this.warnOnce("Engineer probe ignored: the IRC server sent no time tag");

      return;
    }

    const backend = this.backend;

    if (!backend) {
      this.warnOnce("Engineer probe ignored: no backend is bound yet");

      return;
    }

    const admission = this.admit(nonce, time, settings.minIntervalSeconds);

    if (admission !== "ignore") {
      void this.answer(account, nonce, admission === "run" && backend).catch(
        () => {
          this.log.warn("Engineer probe reply was not delivered");
        },
      );
    }
  }

  /**
   * Every fresh request uses up its nonce for `replayMs`, even when it gets no
   * answer. The interval runs from the start of the last probe.
   */
  private admit(nonce: string, time: string, interval: number) {
    const now = this.now();
    const at = Date.parse(time);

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

  /** `run` is the backend for an admitted probe, false for a busy answer. */
  private async answer(
    account: string,
    nonce: string,
    run: EngineerProbeBackend | false,
  ) {
    let result = unknown("busy");

    if (run !== false) {
      try {
        const outcome = await probeOutcome(
          nonce,
          run,
          AbortSignal.any([this.lifetime, AbortSignal.timeout(probeTimeoutMs)]),
        );

        result = outcome.result;

        if (outcome.unsupported) {
          this.warnOnce(unsupportedWarnings[outcome.unsupported]);
        }
      } finally {
        this.running = false;
      }
    }

    if (this.lifetime.aborted) {
      return;
    }

    const nick = await this.client.verifiedNick(account);
    const recipient = this.client.recipientGuard(account, nick);

    await this.client.tagmsg(
      nick,
      { [engineerProbeTag]: probeReply(nonce, result) },
      () => !this.lifetime.aborted && recipient(),
    );
  }
}
