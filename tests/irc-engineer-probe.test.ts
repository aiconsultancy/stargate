import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { engineerProbeBackend } from "../src/app/usage-guard";
import { OpenCodeBackend } from "../src/backends/opencode/opencode";
import { backendSchema, ircSchema } from "../src/config";
import { ClientError } from "@opencode/client";
import { containsCredential } from "../src/lib/credentials";
import { BackendFailure } from "../src/shared/request-failure";
import {
  type EngineerProbeBackend,
  EngineerProbeResponder,
  engineerProbe,
  engineerProbeReasons,
  engineerProbeTag,
  probeNonce,
  probePrompt,
  probeReply,
  replayMs,
} from "../src/transports/irc/engineer-probe";
import { parseMessage } from "../src/transports/irc/protocol";
import wire from "./fixtures/engineer-probe-wire.json";

const { nonce } = wire;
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
  echo:
    reply &&
    (async (prompt, expected, signal) =>
      (await reply(prompt, signal)).includes(expected)),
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

/**
 * What `experimental.generate.text` (@opencode/client 2.3.2) actually throws,
 * through OpenCodeBackend.projectChatGenerate against a local HTTP server:
 * declared statuses (400, 401, 404, 422, 502, 503) throw the server's error
 * body on an Error named by `_tag`; other statuses throw
 * ClientError("UnexpectedStatus") with `{status}`; a failed fetch throws
 * ClientError("Transport") with the socket error as its cause.
 */
describe("OpenCode generate failures", () => {
  const opencode = (url: string) => {
    const config = Schema.decodeUnknownSync(backendSchema)({
      type: "opencode",
      url,
      directory: "/workspace",
    });

    if (config.type !== "opencode") {
      throw new Error("expected OpenCode");
    }

    return new OpenCodeBackend(config);
  };

  const probeBackend = (instance: OpenCodeBackend): EngineerProbeBackend => ({
    echo: (prompt, expected, on) => instance.generateEcho(prompt, expected, on),
    blocked: async () => false,
  });

  const answer = async (response: () => Response) => {
    const server = Bun.serve({ port: 0, fetch: response });

    try {
      return await engineerProbe(
        nonce,
        probeBackend(opencode(`http://127.0.0.1:${server.port}`)),
        signal,
      );
    } finally {
      await server.stop(true);
    }
  };

  const json = (status: number, body: unknown) => () =>
    Response.json(body, { status });

  test("a generic routing or proxy 404 stays inconclusive", async () => {
    expect(
      await answer(
        () =>
          new Response("<h1>Not Found</h1>", {
            status: 404,
            headers: { "content-type": "text/html" },
          }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
    expect(await answer(json(404, { message: "no route" }))).toEqual({
      verdict: "unknown",
      reason: "provider",
    });
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "provider",
          status: 404,
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
  });

  test("transient model-service errors stay inconclusive", async () => {
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "overloaded",
          message: "model overloaded",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
    expect(
      await answer(
        json(503, { _tag: "ServiceUnavailableError", message: "x" }),
      ),
    ).toEqual({ verdict: "unknown", reason: "provider" });
    expect(
      await answer(json(502, { _tag: "ModelUnavailableError", message: "x" })),
    ).toEqual({ verdict: "unknown", reason: "provider" });
  });

  test("the server's typed model lookup is definitive", async () => {
    expect(
      await answer(
        json(404, {
          _tag: "ModelNotFoundError",
          providerID: "example",
          modelID: "missing",
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "failed", reason: "model" });
    expect(
      await answer(
        json(422, {
          _tag: "UnsupportedModelError",
          providerID: "example",
          modelID: "image-only",
          capability: "text",
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "failed", reason: "model" });
  });

  test("quota, auth and timeout statuses", async () => {
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "rate_limit",
          status: 429,
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "quota" });
    expect(
      await answer(
        json(502, {
          _tag: "ProviderRequestError",
          providerID: "example",
          reason: "authentication",
          status: 401,
          message: "x",
        }),
      ),
    ).toEqual({ verdict: "unknown", reason: "auth" });
    expect(await answer(json(429, {}))).toEqual({
      verdict: "unknown",
      reason: "quota",
    });
    expect(await answer(json(504, {}))).toEqual({
      verdict: "unknown",
      reason: "timeout",
    });
  });

  test("the gateway's own OpenCode server refused: unreached", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = server.port;
    await server.stop(true);

    expect(
      await engineerProbe(
        nonce,
        probeBackend(opencode(`http://127.0.0.1:${port}`)),
        signal,
      ),
    ).toEqual({ verdict: "failed", reason: "unreached" });
  });

  test("a reply credential redaction would rewrite still proves the round trip", async () => {
    const reply = `Token: ${nonce}`;
    let prompt = "";

    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        prompt = Schema.decodeUnknownSync(
          Schema.Struct({ prompt: Schema.String }),
        )(await request.json()).prompt;

        return Response.json({ data: { text: reply } });
      },
    });

    try {
      const instance = opencode(`http://127.0.0.1:${server.port}`);

      // The redacting path loses the nonce; the probe checks the raw reply.
      expect(await instance.projectChatGenerate("x", signal)).toBe(
        "Token: [REDACTED]",
      );
      expect(
        await engineerProbe(nonce, probeBackend(instance), signal),
      ).toEqual({ verdict: "ok", reason: "ok" });
      expect(prompt).toBe(probePrompt(nonce));
      expect(containsCredential(prompt)).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("a server that never answers: Transport error, unknown,timeout", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Promise<Response>(() => {}),
    });

    try {
      const instance = opencode(`http://127.0.0.1:${server.port}`);

      const thrown = await instance
        .generateEcho("x", nonce, AbortSignal.timeout(100))
        .catch((error: unknown) => error);

      // The installed client wraps the aborted fetch.
      expect(thrown).toBeInstanceOf(ClientError);
      expect(thrown instanceof ClientError ? thrown.reason : "").toBe(
        "Transport",
      );
      expect(
        await engineerProbe(
          nonce,
          probeBackend(instance),
          AbortSignal.timeout(100),
        ),
      ).toEqual({ verdict: "unknown", reason: "timeout" });
    } finally {
      await server.stop(true);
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
      echo: async () => (await release.promise).includes(nonce),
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
      echo: (_prompt, _expected, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            cancelled = true;
            reject(signal.reason);
          });
        }),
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

test("engineerProbeBackend binds generateEcho and the guard's paused providers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "probe-guard-"));
  const stateFile = join(directory, "usage-guard.json");

  const receipt = (mode: string, prefix: string) => ({
    remainingPercent: 1,
    observedAt: 1,
    resetAt: null,
    modelPrefixes: [prefix],
    mode,
    notice: null,
    attempted: [],
  });

  const opencode = (model?: { providerID: string; id: string }) =>
    Schema.decodeUnknownSync(backendSchema)({
      type: "opencode",
      url: "http://localhost:4096",
      directory: "/workspace",
      ...(model && { model }),
    });

  const claude = opencode({ providerID: "claude-proxy", id: "claude-example" });
  const echo = { generateEcho: async () => true };

  const blocked = (
    guard: Parameters<typeof engineerProbeBackend>[1],
    config: ReturnType<typeof opencode>,
  ) => engineerProbeBackend(echo, guard, config).blocked();

  expect(engineerProbeBackend(echo, undefined, claude).echo).toBeFunction();
  expect(engineerProbeBackend({}, undefined, claude).echo).toBeUndefined();

  try {
    await writeFile(
      stateFile,
      JSON.stringify({
        claude: receipt("warn", "claude-proxy/"),
        codex: receipt("pause", "codex/"),
      }),
    );
    expect(await blocked({ enabled: true, stateFile }, claude)).toBe(false);
    // An unknown model is paused by any paused provider.
    expect(await blocked({ enabled: true, stateFile }, opencode())).toBe(true);
    expect(await blocked({ enabled: false, stateFile }, opencode())).toBe(
      false,
    );
    expect(await blocked(undefined, opencode())).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
