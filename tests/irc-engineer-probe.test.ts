import { describe, expect, test } from "bun:test";
import { OpenCode } from "@opencode/client";
import {
  EngineerProbeGate,
  engineerProbe,
  engineerProbeTag,
  probeNonce,
  probeReply,
} from "../src/transports/irc/engineer-probe";
import type { IrcMessage } from "../src/transports/irc/protocol";

const nonce = "0123456789abcdef0123456789abcdef";

const message = (value: string): IrcMessage => ({
  tags: new Map([[engineerProbeTag, value]]),
  command: "TAGMSG",
  params: ["officer"],
});

describe("engineer probe", () => {
  test("parses only ask with 32 lowercase hex", () => {
    expect(probeNonce(message(`ask,${nonce}`))).toBe(nonce);
    expect(probeNonce(message(`ask,${nonce.toUpperCase()}`))).toBeUndefined();
    expect(probeNonce(message("ask,abc"))).toBeUndefined();
    expect(probeNonce(message(`ok,${nonce}`))).toBeUndefined();
  });

  test("gate: stale, replay, busy in flight and too soon", () => {
    let now = Date.parse("2026-12-22T12:00:00Z");
    const gate = new EngineerProbeGate(() => now);
    const iso = () => new Date(now).toISOString();
    const other = "f".repeat(32);

    expect(gate.admit(nonce, new Date(now - 31_000).toISOString(), 60)).toBe(
      "ignore",
    );
    expect(gate.admit(nonce, undefined, 60)).toBe("ignore");
    expect(gate.admit(nonce, iso(), 60)).toBe("run");
    expect(gate.admit(nonce, iso(), 60)).toBe("ignore");
    expect(gate.admit(other, iso(), 60)).toBe("busy");
    gate.done();
    now += 30_000;
    expect(gate.admit("e".repeat(32), iso(), 60)).toBe("busy");
    now += 31_000;
    expect(gate.admit("d".repeat(32), iso(), 60)).toBe("run");
  });

  test("ok only when the nonce comes back; reply omits generated text", async () => {
    const signal = new AbortController().signal;

    const ok = await engineerProbe(
      nonce,
      async () => `token ${nonce} secret`,
      () => false,
      signal,
    );

    expect(ok).toEqual({ verdict: "ok", reason: "ok" });
    expect(probeReply(nonce, ok)).toBe(`ok,${nonce},ok`);

    expect(
      await engineerProbe(
        nonce,
        async () => "nope",
        () => false,
        signal,
      ),
    ).toEqual({
      verdict: "unknown",
      reason: "nonce",
    });
  });

  test("unsupported backend and usage cutoff skip the model", async () => {
    const signal = new AbortController().signal;
    let calls = 0;

    expect(await engineerProbe(nonce, undefined, () => false, signal)).toEqual({
      verdict: "unknown",
      reason: "unsupported",
    });
    expect(
      await engineerProbe(
        nonce,
        async () => String(++calls),
        () => true,
        signal,
      ),
    ).toEqual({ verdict: "unknown", reason: "quota" });
    expect(calls).toBe(0);
  });

  test("maps failures", async () => {
    const signal = new AbortController().signal;

    const fail = (error: unknown) =>
      engineerProbe(
        nonce,
        () => Promise.reject(error),
        () => false,
        signal,
      );

    const status = (code: number) =>
      Object.assign(new Error("UnexpectedStatus"), {
        reason: "UnexpectedStatus",
        cause: { status: code },
      });

    const refused = Object.assign(new Error("Transport"), {
      reason: "Transport",
      cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
    });

    expect(await fail(status(429))).toEqual({
      verdict: "unknown",
      reason: "quota",
    });
    expect(await fail(status(401))).toEqual({
      verdict: "unknown",
      reason: "auth",
    });
    expect(await fail(status(404))).toEqual({
      verdict: "failed",
      reason: "model",
    });
    expect(await fail(status(504))).toEqual({
      verdict: "unknown",
      reason: "timeout",
    });
    expect(await fail(status(500))).toEqual({
      verdict: "unknown",
      reason: "provider",
    });
    expect(await fail(refused)).toEqual({
      verdict: "failed",
      reason: "unreached",
    });
    expect(
      await fail(
        Object.assign(new Error("Transport"), { reason: "Transport" }),
      ),
    ).toEqual({ verdict: "unknown", reason: "network" });
  });
});

describe("experimental.generate.text failures (@opencode/client)", () => {
  const generateWith = (status: number, body: unknown) => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json(body, { status }),
    });

    const client = OpenCode.make({
      baseUrl: `http://127.0.0.1:${server.port}`,
    });

    return {
      generate: async (prompt: string, signal: AbortSignal) =>
        (await client.experimental.generate.text({ prompt }, { signal })).text,
      stop: () => server.stop(true),
    };
  };

  const run = async (status: number, body: unknown) => {
    const { generate, stop } = generateWith(status, body);

    try {
      return await engineerProbe(
        nonce,
        generate,
        () => false,
        new AbortController().signal,
      );
    } finally {
      await stop();
    }
  };

  test("undeclared status: ClientError UnexpectedStatus with {status} cause", async () => {
    expect(await run(429, {})).toEqual({ verdict: "unknown", reason: "quota" });
    expect(await run(403, {})).toEqual({ verdict: "unknown", reason: "auth" });
    expect(await run(504, {})).toEqual({
      verdict: "unknown",
      reason: "timeout",
    });
  });

  test("declared status: the server body on an Error named by its _tag", async () => {
    expect(
      await run(404, { _tag: "ModelNotFoundError", message: "x" }),
    ).toEqual({
      verdict: "failed",
      reason: "model",
    });
    expect(await run(401, { _tag: "ProviderAuthError", message: "x" })).toEqual(
      {
        verdict: "unknown",
        reason: "auth",
      },
    );
  });

  test("own server refused: ClientError Transport, unreached", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = server.port;
    await server.stop(true);
    const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}` });

    expect(
      await engineerProbe(
        nonce,
        async (prompt, signal) =>
          (await client.experimental.generate.text({ prompt }, { signal }))
            .text,
        () => false,
        new AbortController().signal,
      ),
    ).toEqual({ verdict: "failed", reason: "unreached" });
  });
});
