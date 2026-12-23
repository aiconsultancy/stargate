import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { ircSchema } from "../src/config";
import { BackendFailure } from "../src/shared/request-failure";
import {
  type EngineerProbeBackend,
  EngineerProbeResponder,
  engineerProbe,
  engineerProbeReasons,
  engineerProbeTag,
  probeNonce,
  probeReply,
  replayMs,
  unsupportedWarnings,
} from "../src/transports/irc/engineer-probe";
import { ModelOutOfReach } from "../src/backends/backend";
import { parseMessage } from "../src/transports/irc/protocol";
import wire from "./fixtures/engineer-probe-wire.json";

const { nonce } = wire;
const exampleModel = { providerID: "example", id: "model" };
const signal = new AbortController().signal;

const tagged = (value: string) => ({
  tags: new Map([[engineerProbeTag, value]]),
  command: "TAGMSG",
  params: ["example-officer"],
});

type Reply = (prompt: string, signal: AbortSignal) => Promise<string>;

/** A backend whose raw reply comes from `reply`, checked like the adapter does. */
const backend = (
  reply: Reply | undefined,
  blocked = false,
): EngineerProbeBackend => ({
  probe: reply && {
    model: async () => exampleModel,
    echo: async (prompt, expected, _model, signal) =>
      (await reply(prompt, signal)).includes(expected),
  },
  blocked: async () => blocked,
});

const probe = (reply: Reply | undefined, blocked = false, on = signal) =>
  engineerProbe(nonce, backend(reply, blocked), on);

describe("engineer probe wire fixture", () => {
  test("tag, reasons and request line", () => {
    expect(wire.tag).toBe(engineerProbeTag);
    expect(wire.reasons).toEqual([...engineerProbeReasons]);

    const line = parseMessage(wire.request.line);

    expect(line?.command).toBe("TAGMSG");
    expect(line && probeNonce(line)).toBe(nonce);
    expect(probeNonce(tagged(wire.request.value))).toBe(nonce);
  });

  test("invalid requests are not probes", () => {
    for (const value of wire.invalidRequests) {
      expect(probeNonce(tagged(value))).toBeUndefined();
    }
  });

  test("Stargate produces exactly the fixture's reply values", async () => {
    // Each path that ends in a reply; the §3 results are the installer's tests.
    const fail = (error: unknown) => probe(() => Promise.reject(error));

    const typed = (kind: "model" | "auth" | "network") =>
      fail(new BackendFailure(kind, { ran: false }));

    const refused = Object.assign(new Error("Transport"), {
      cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
    });

    const expired = new AbortController();
    expired.abort(new DOMException("deadline", "TimeoutError"));

    const results = [
      await probe(async () => nonce),
      await probe(async () => "no"),
      await probe(async () => nonce, true),
      await probe(undefined),
      { verdict: "unknown", reason: "busy" } as const,
      await typed("auth"),
      await typed("network"),
      await typed("model"),
      await fail(new Error("anything")),
      await fail(refused),
      await probe(
        () => Promise.reject(new Error("aborted")),
        false,
        expired.signal,
      ),
    ];

    const produced = new Set(
      results.map((result) => probeReply(nonce, result)),
    );

    expect(produced).toEqual(new Set(wire.replies.map((reply) => reply.value)));

    for (const value of wire.invalidReplies) {
      expect(produced.has(value)).toBe(false);
    }
  });
});

describe("engineer probe", () => {
  test("ok only when the nonce comes back", async () => {
    expect(await probe(async () => `token ${nonce} secret`)).toEqual({
      verdict: "ok",
      reason: "ok",
    });
    expect(await probe(async () => "nope")).toEqual({
      verdict: "unknown",
      reason: "nonce",
    });
  });

  test("unsupported backend and usage cutoff skip the model", async () => {
    let calls = 0;

    const generate = async () => {
      calls++;

      return nonce;
    };

    expect(await probe(undefined)).toEqual({
      verdict: "unknown",
      reason: "unsupported",
    });
    expect(await probe(generate, true)).toEqual({
      verdict: "unknown",
      reason: "quota",
    });
    expect(
      await engineerProbe(
        nonce,
        {
          ...backend(generate),
          blocked: () => Promise.reject(new Error("unreadable policy")),
        },
        signal,
      ),
    ).toEqual({ verdict: "unknown", reason: "quota" });
    expect(calls).toBe(0);
  });

  test("a model read error never gives failed,model", async () => {
    expect(
      await engineerProbe(
        nonce,
        {
          probe: {
            model: () =>
              Promise.reject(new BackendFailure("model", { ran: false })),
            echo: async () => true,
          },
          blocked: async () => false,
        },
        signal,
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
  });

  test("only a typed model failure is definitive", async () => {
    const fail = (error: unknown) => probe(() => Promise.reject(error));

    expect(await fail(new BackendFailure("model", { ran: false }))).toEqual({
      verdict: "failed",
      reason: "model",
    });
    expect(await fail(new BackendFailure("auth", { ran: false }))).toEqual({
      verdict: "unknown",
      reason: "auth",
    });
    expect(await fail(new BackendFailure("quota", { ran: false }))).toEqual({
      verdict: "unknown",
      reason: "quota",
    });
    expect(await fail(new BackendFailure("crash", { ran: false }))).toEqual({
      verdict: "unknown",
      reason: "provider",
    });

    // Untyped errors, whatever their name, prove nothing; only the signal
    // Says a deadline passed.
    for (const name of [
      "ModelNotFoundError",
      "ModelOverloadedError",
      "TimeoutError",
    ]) {
      expect(await fail(Object.assign(new Error("x"), { name }))).toEqual({
        verdict: "unknown",
        reason: "provider",
      });
    }
  });
});

describe("engineerProbe configuration", () => {
  const irc = (raw: Record<string, unknown>) =>
    Schema.decodeUnknownResult(ircSchema)({
      id: "officer-ship",
      server: { host: "127.0.0.1", port: 6667, tls: false },
      account: "officer",
      passwordEnv: "STARGATE_IRC_OFFICER",
      channels: ["#ship"],
      backend: {
        type: "opencode",
        url: "http://localhost:4096",
        directory: "/workspace",
      },
      ...raw,
    });

  test("defaults and bounds", () => {
    const decoded = irc({ engineerProbe: { account: "chief-engineer" } });

    expect(decoded._tag).toBe("Success");
    expect(
      decoded._tag === "Success" ? decoded.success.engineerProbe : undefined,
    ).toEqual({ account: "chief-engineer", minIntervalSeconds: 60 });

    for (const minIntervalSeconds of [0, 9, 3601, 1.5]) {
      expect(
        irc({
          engineerProbe: { account: "chief-engineer", minIntervalSeconds },
        })._tag,
      ).toBe("Failure");
    }
  });

  test("rejects its own account and backends without generation", () => {
    expect(
      irc({
        backend: {
          type: "codex",
          directory: "/workspace",
          model: "gpt-example",
          provider: {
            baseURL: "http://127.0.0.1:8317/v1",
            apiKeyEnv: "EXAMPLE_KEY",
          },
        },
      })._tag,
    ).toBe("Success");
    expect(irc({ engineerProbe: { account: "Officer" } })._tag).toBe("Failure");
    expect(
      irc({
        engineerProbe: { account: "Officer-Chief" },
        crew: [
          {
            id: "chief",
            account: "officer-chief",
            passwordEnv: "STARGATE_IRC_OFFICER_CHIEF",
            channels: ["#ship"],
            backend: {
              type: "opencode",
              url: "http://localhost:4096",
              directory: "/workspace",
            },
          },
        ],
      })._tag,
    ).toBe("Failure");
    expect(
      irc({
        engineerProbe: { account: "chief-engineer" },
        backend: {
          type: "codex",
          directory: "/workspace",
          model: "gpt-example",
          provider: {
            baseURL: "http://127.0.0.1:8317/v1",
            apiKeyEnv: "EXAMPLE_KEY",
          },
        },
      })._tag,
    ).toBe("Failure");
  });
});

describe("EngineerProbeResponder", () => {
  const settings = { account: "chief-engineer", minIntervalSeconds: 60 };

  function responder(options: { configured?: boolean; warn?: string[] } = {}) {
    const sent: string[] = [];
    const lifetime = new AbortController();
    let now = Date.parse("2026-12-22T12:00:00Z");

    const client = {
      nick: "example-officer",
      fold: (value: string) => value.toLowerCase(),
      verifiedNick: async () => "engineer",
      recipientGuard: () => () => true,
      tagmsg: async (_target: string, tags: Record<string, string>) => {
        sent.push(tags[engineerProbeTag] ?? "");
      },
    };

    const instance = new EngineerProbeResponder(
      client,
      () => (options.configured === false ? undefined : settings),
      lifetime.signal,
      { warn: (text: string) => options.warn?.push(text) },
      () => now,
    );

    const message = (value: string, extra: Record<string, string> = {}) => ({
      tags: new Map(
        Object.entries({
          time: new Date(now).toISOString(),
          account: "chief-engineer",
          [engineerProbeTag]: value,
          ...extra,
        }),
      ),
      command: "TAGMSG",
      params: ["example-officer"],
    });

    return {
      instance,
      sent,
      lifetime,
      message,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  test("claims only private probe TAGMSGs while configured", () => {
    const { instance, message } = responder();
    const probe = message(wire.request.value);

    expect(instance.claims(probe)).toBe(true);
    expect(instance.claims({ ...probe, params: ["#ship"] })).toBe(false);
    expect(instance.claims({ ...probe, command: "PRIVMSG" })).toBe(false);
    expect(
      instance.claims({
        ...probe,
        tags: new Map([["+draft/react", "x"]]),
      }),
    ).toBe(false);
    expect(responder({ configured: false }).instance.claims(probe)).toBe(false);
  });

  test("bounds busy answers within an interval", async () => {
    const { instance, sent, message } = responder();
    const release = Promise.withResolvers<string>();
    instance.bind({
      probe: {
        model: async () => exampleModel,
        echo: async () => (await release.promise).includes(nonce),
      },
      blocked: async () => false,
    });

    instance.receive(message(wire.request.value));

    for (const digit of "123456") {
      instance.receive(message(`ask,${digit.repeat(32)}`));
    }

    await settle();
    expect(sent).toEqual(
      ["1", "2", "3"].map((digit) => `unknown,${digit.repeat(32)},busy`),
    );
    release.resolve(nonce);
    await settle();
    expect(sent.at(-1)).toBe(`ok,${nonce},ok`);
  });

  test("detach cancels the in-flight call and sends nothing", async () => {
    const { instance, sent, lifetime, message } = responder();
    let cancelled = false;

    instance.bind({
      probe: {
        model: async () => exampleModel,
        echo: (_prompt, _expected, _model, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              cancelled = true;
              reject(signal.reason);
            });
          }),
      },
      blocked: async () => false,
    });

    instance.receive(message(wire.request.value));
    await settle();
    lifetime.abort();
    await settle();
    expect(cancelled).toBe(true);
    expect(sent).toEqual([]);
  });

  test("a nonce is refused for ten minutes, then accepted again", async () => {
    const { instance, sent, message, advance } = responder();
    instance.bind(backend(async () => nonce));

    instance.receive(message(wire.request.value));
    await settle();
    advance(replayMs - 1);
    instance.receive(message(wire.request.value));
    await settle();
    expect(sent).toEqual([`ok,${nonce},ok`]);
    advance(1);
    instance.receive(message(wire.request.value));
    await settle();
    expect(sent).toEqual([`ok,${nonce},ok`, `ok,${nonce},ok`]);
  });

  test("a request without a server time tag is stale: no answer, one warning", async () => {
    const warnings: string[] = [];
    const { instance, sent, message } = responder({ warn: warnings });
    instance.bind(backend(async () => nonce));
    const bare = message(wire.request.value);
    bare.tags.delete("time");

    instance.receive(bare);
    instance.receive({
      ...bare,
      tags: new Map([
        ...bare.tags,
        [engineerProbeTag, `ask,${"e".repeat(32)}`],
      ]),
    });
    await settle();
    expect(sent).toEqual([]);
    expect(warnings).toEqual([
      "Engineer probe ignored: the IRC server sent no time tag",
    ]);

    // The nonce was not used up, so a timed retry is answered.
    instance.receive(message(wire.request.value));
    await settle();
    expect(sent).toEqual([`ok,${nonce},ok`]);
  });

  test("an unbound responder answers nothing and says so once", async () => {
    const warnings: string[] = [];
    const { instance, sent, message } = responder({ warn: warnings });

    instance.receive(message(wire.request.value));
    instance.receive(message(`ask,${"e".repeat(32)}`));
    await settle();
    expect(sent).toEqual([]);
    expect(warnings).toEqual([
      "Engineer probe ignored: no backend is bound yet",
    ]);
  });

  test("each cause of unsupported is warned once, in its own words", async () => {
    const warnings: string[] = [];
    const { instance, sent, message, advance } = responder({ warn: warnings });

    const causes: EngineerProbeBackend[] = [
      { probe: undefined, blocked: async () => false },
      {
        probe: { model: async () => undefined, echo: async () => true },
        blocked: async () => false,
      },
      {
        probe: {
          model: async () => exampleModel,
          echo: () => Promise.reject(new ModelOutOfReach()),
        },
        blocked: async () => false,
      },
    ];

    for (const [index, cause] of [...causes, ...causes].entries()) {
      instance.bind(cause);
      instance.receive(message(`ask,${String(index).repeat(32)}`));
      await settle();
      advance(61_000);
    }

    expect(new Set(sent)).toEqual(
      new Set(
        [0, 1, 2, 3, 4, 5].map(
          (index) => `unknown,${String(index).repeat(32)},unsupported`,
        ),
      ),
    );
    expect(warnings).toEqual([
      unsupportedWarnings.backend,
      unsupportedWarnings.model,
      unsupportedWarnings.reach,
    ]);
  });

  test("ignores stale, future and wrong-account requests", async () => {
    const { instance, sent, message } = responder();
    instance.bind(backend(async () => nonce));

    const at = (ms: number) =>
      new Date(Date.parse("2026-12-22T12:00:00Z") + ms).toISOString();

    instance.receive(message(wire.request.value, { time: at(-30_000) }));
    instance.receive(message(wire.request.value, { time: at(30_000) }));
    instance.receive(message(wire.request.value, { account: "someone" }));
    await settle();
    expect(sent).toEqual([]);
  });
});
