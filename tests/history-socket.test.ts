import { afterEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { Socket, connect } from "node:net";
import { join } from "node:path";
import type { MessageListInput } from "@opencode/client";
import { ID, runSessionID } from "@opencode/schema/automation";
import { Result, Schema } from "effect";
import {
  nativeHistoryBytes,
  nativeHistoryReader,
} from "../src/backends/opencode/native-history";
import { readConfiguration } from "../src/app/setup";
import { configSchema, loadConfig } from "../src/config";
import { observeExecution } from "../src/coordination/crew/execution/reconciliation";
import { readTaskResult } from "../src/coordination/crew/execution/result";
import { connectHistoryAPI } from "../src/coordination/crew/history/api";
import { CrewHistory } from "../src/coordination/crew/history/history";
import { crewMessageMetadataKey } from "../src/coordination/crew/message-protocol";
import { teamSchema } from "../src/coordination/crew/team";
import { openHistorySocket } from "../src/coordination/fleet/history-socket";
import { flockCommand } from "../src/lib/unix-socket";
import { bot } from "./fixtures";
import { captain, ownership, section } from "./subspace-fixture";

const root = "/api/session";

const session = {
  id: "ses_sample",
  agent: "worker",
  location: { directory: "/workspace" },
  metadata: { stargateCrew: { namespace: "sample", crewID: "worker" } },
};

const detail = `${root}/${session.id}`;
const host = "history.invalid";
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

async function socketDirectory() {
  const parent = await mkdtemp(
    join(process.platform === "darwin" ? "/private/tmp" : "/tmp", "history-"),
  );

  cleanup.push(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "private");
  await mkdir(directory);
  await chmod(directory, 0o2750);

  const expectedGid = (await lstat(directory)).gid;

  return {
    directory,
    path: join(directory, "history.sock"),
    parent,
    expectedGid,
  };
}

async function fixture(signal?: AbortSignal) {
  const paths = await socketDirectory();
  const calls: { method: string; url: string; headers: Headers }[] = [];

  let respond = (_request: Request): Response | Promise<Response> =>
    Response.json({ data: [], cursor: {} });

  const native = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      calls.push({
        method: request.method,
        url: request.url,
        headers: new Headers(request.headers),
      });

      return respond(request);
    },
  });

  cleanup.push(() => native.stop(true));

  const listener = await openHistorySocket(
    paths.path,
    nativeHistoryReader(
      {
        url: native.url.href,
        headersEnv: {
          "x-fixture-credential": "STARGATE_TEST_HISTORY_CREDENTIAL",
        },
      },
      { STARGATE_TEST_HISTORY_CREDENTIAL: "fixture-only" },
    ),
    { ...ownership, expectedGid: paths.expectedGid, ...(signal && { signal }) },
  );

  cleanup.push(listener.close);

  return {
    ...paths,
    calls,
    listener,
    url: native.url.href,
    answer(handler: typeof respond) {
      respond = handler;
    },
  };
}

function raw(path: string) {
  const socket = connect(path);
  const chunks: Buffer[] = [];
  const connected = once(socket, "connect");
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  socket.on("error", () => {});

  const answer = new Promise<Buffer>((resolve) => {
    socket.once("close", () => {
      resolve(Buffer.concat(chunks));
    });
  });

  cleanup.push(() => socket.destroy());

  return { socket, connected, answer };
}

async function exchange(path: string, wire: string) {
  const client = raw(path);
  await client.connected;
  client.socket.write(wire);
  const response = await client.answer;
  const boundary = response.indexOf("\r\n\r\n");

  return {
    status: Number(response.toString("ascii", 0, 20).split(" ")[1]),
    body: response.subarray(boundary + 4),
  };
}

const request = (path: string, method = "GET", headers = "") =>
  `${method} ${path} HTTP/1.1\r\nHost: ${host}\r\n${headers}\r\n`;

test("the seven reads preserve native envelopes and pass only the configured credential", async () => {
  const f = await fixture();

  const envelopes = new Map([
    [root, { data: [session], cursor: { next: "next" } }],
    [`${root}/active`, { data: { [session.id]: { type: "prompt" } } }],
    [detail, { data: session }],
    [
      `${detail}/message`,
      {
        data: [{ id: "msg_sample", type: "assistant" }],
        cursor: { next: "next" },
      },
    ],
    [`${detail}/inbox`, { data: [{ id: "msg_queued" }] }],
    [`${detail}/form`, { data: [{ id: "form_sample" }] }],
    [`${detail}/permission`, { data: [{ id: "permission_sample" }] }],
  ]);

  f.answer((incoming) =>
    Response.json(envelopes.get(new URL(incoming.url).pathname)),
  );

  for (const [path, envelope] of envelopes) {
    const response = await exchange(
      f.path,
      request(
        path,
        "GET",
        "Cookie: from-client\r\nAuthorization: from-client\r\nx-fixture-credential: from-client\r\n",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.body.toString()).toBe(JSON.stringify(envelope));
  }

  expect(
    f.calls.map(({ method, url }) => [method, new URL(url).pathname]),
  ).toEqual([...envelopes.keys()].map((path) => ["GET", path]));

  for (const call of f.calls) {
    expect(call.headers.get("x-fixture-credential")).toBe("fixture-only");
    expect(call.headers.get("authorization")).toBeNull();
    expect(call.headers.get("cookie")).toBeNull();
  }
});

test("page limits, filters, order and cursors reach the native client once per page", async () => {
  const f = await fixture();
  const cursor = "a=+/& café";
  f.answer(() =>
    Response.json({
      data: Array.from({ length: 100 }, () => session),
      cursor: { next: cursor },
    }),
  );

  const list = await exchange(
    f.path,
    request(`${root}?limit=100&order=asc&search=title`),
  );

  expect(list.status).toBe(200);
  expect(list.body.toString()).toContain(JSON.stringify({ next: cursor }));

  const messages = `${detail}/message?order=desc&type=future-type&cursor=${encodeURIComponent(cursor)}`;
  expect((await exchange(f.path, request(messages))).status).toBe(200);

  expect(
    f.calls.map(({ url }) => Object.fromEntries(new URL(url).searchParams)),
  ).toEqual([
    { limit: "100", order: "asc", search: "title" },
    { limit: "100", order: "desc", type: "future-type", cursor },
  ]);

  expect((await exchange(f.path, request(`${root}?limit=99`))).status).toBe(
    502,
  );
  expect(
    (await exchange(f.path, request(`${detail}/message?limit=1`))).status,
  ).toBe(502);
  expect((await exchange(f.path, request(`${root}?limit=101`))).status).toBe(
    404,
  );
  expect(f.calls).toHaveLength(4);
});

test("target, raw header and decoded value limits accept their exact boundaries", async () => {
  const f = await fixture();
  const prefix = `${root}?cursor=`;

  const encoded = (size: number) => {
    const total = size % 2 === prefix.length % 2 ? 4096 : 4095;
    const escaped = (size - prefix.length - total) / 2;

    return prefix + "%61".repeat(escaped) + "a".repeat(total - escaped);
  };

  const padding = " ".repeat(
    16 * 1024 - Buffer.byteLength(`Host: ${host}\r\nX-Bound: x\r\n\r\n`),
  );

  const multiByte = encodeURIComponent("é".repeat(100));

  for (const wire of [
    request(encoded(8192), "GET", `X-Bound: ${padding}x\r\n`),
    request(`${root}?cursor=${"a".repeat(4096)}`),
    request(`${root}?search=${multiByte}`),
    request(`${detail}/message?type=${multiByte}`),
    request(`${root}/ses_${"z".repeat(128)}`),
    request(root, "GET", `X-Bound: ${padding}x\r\n`),
  ]) {
    expect((await exchange(f.path, wire)).status).toBe(200);
  }

  for (const target of [
    encoded(8193),
    `${root}?cursor=${"a".repeat(4097)}`,
    `${root}?search=${multiByte}a`,
    `${detail}/message?type=${multiByte}a`,
    `${root}/ses_${"z".repeat(129)}`,
  ]) {
    expect((await exchange(f.path, request(target))).status).toBe(404);
  }

  expect(
    (await exchange(f.path, request(root, "GET", `X-Bound: ${padding} x\r\n`)))
      .status,
  ).toBe(400);
  expect(f.calls).toHaveLength(6);
});

test("mutations, unlisted reads and malformed requests make no native calls", async () => {
  const f = await fixture();

  for (const method of [
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
    "OPTIONS",
    "CONNECT",
    "TRACE",
    "CUSTOM",
  ]) {
    expect((await exchange(f.path, request(root, method))).status).toBe(405);
  }

  for (const target of [
    "http://history.invalid/api/session",
    "//history.invalid/api/session",
    `${root}#`,
    `${root}/%73es_sample`,
    `${root}\\active`,
    `${root}/./active`,
    `${root}/user-supplied`,
    `${root}/ses_a.b`,
    `${root}/ses_a%5fb`,
    `${root}/ses_a\\b`,
    `${root}/ses_a/b`,
    `${detail}/export`,
    `${detail}/inbox/msg_sample`,
    `${detail}/permission/permission_sample`,
    `${detail}/form/form_sample`,
    `${detail}/message/msg_sample`,
    "/api/rpc",
    `${root}/active?limit=1`,
    `${root}?limit=1&%6cimit=2`,
    `${root}?search=`,
    `${root}?search=%FF`,
    `${root}?cursor=%00`,
    `${root}?order=newest`,
    `${root}?limit=0`,
    `${root}?limit=1&cursor=x&order=asc&search=y&officer=z`,
    `${root}?directory=/workspace`,
    `${root}?endpoint=other`,
    `${root}?credential=override`,
    `${detail}/message?search=title`,
  ]) {
    expect((await exchange(f.path, request(target))).status).toBe(404);
  }

  for (const wire of [
    request(`${root}/a b`),
    request(`${root}/é`),
    `GET ${root} HTTP/2.0\r\nHost: ${host}\r\n\r\n`,
    `GET ${root} HTTP/1.1\r\nHost: wrong.invalid\r\n\r\n`,
    `GET ${root} HTTP/1.1\r\n\r\n`,
    request(root, "GET", `Host: ${host}\r\n`),
    request(root, "GET", "Invalid Header: value\r\n"),
    request(root, "GET", "X-Test: value\r\n folded\r\n"),
    request(root, "GET", "Content-Length: 1\r\n") + "x",
    request(root, "GET", "Content-Length: 0\r\nContent-Length: 0\r\n"),
    request(root, "GET", "Transfer-Encoding: chunked\r\n"),
    request(root) + "extra",
  ]) {
    expect((await exchange(f.path, wire)).status).toBe(400);
  }

  expect(f.calls).toHaveLength(0);
});

test("redirects and bad or oversized responses have a fixed 502 body", async () => {
  const f = await fixture();
  const responseHeaders = { "content-type": "application/json" };
  const padding = " ".repeat(nativeHistoryBytes - 2);

  f.answer(() => new Response(padding + "{}", { headers: responseHeaders }));
  const exact = await exchange(f.path, request(detail));
  expect(exact.status).toBe(200);
  expect(exact.body).toHaveLength(nativeHistoryBytes);

  for (const answer of [
    () =>
      new Response(padding + " {}", {
        headers: {
          ...responseHeaders,
          "content-length": String(nativeHistoryBytes + 1),
        },
      }),
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from(padding));
            controller.enqueue(Buffer.from(" {}"));
            controller.close();
          },
        }),
        { headers: responseHeaders },
      ),
    () => Response.redirect(new URL("/other", f.calls[0]?.url)),
    () => new Response("plain error", { status: 418 }),
    () => new Response("malformed", { status: 200, headers: responseHeaders }),
    () =>
      new Response(Uint8Array.of(34, 255, 34), { headers: responseHeaders }),
    () => new Response("{}", { status: 200 }),
  ]) {
    f.answer(answer);
    const response = await exchange(f.path, request(detail));
    expect(response.status).toBe(502);
    expect(response.body.toString()).toBe("{}");
  }

  for (const status of [400, 401, 403, 404, 429, 500, 503]) {
    f.answer((incoming) =>
      Response.json(
        { message: incoming.headers.get("x-fixture-credential") },
        { status },
      ),
    );
    const response = await exchange(f.path, request(detail));
    expect(response.status).toBe(status < 500 ? status : 502);
    expect(response.body.toString()).toBe("{}");
  }

  expect(f.calls).toHaveLength(15);
});

test("the native reader allocates the declared length or one capped buffer for chunked bodies", async () => {
  const first = '{"data":';
  const last = '{"id":"ses_sample"}}';
  const length = Buffer.byteLength(first + last);
  let declared = true;
  let padding = "";

  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");

    if (declared) {
      response.setHeader("content-length", length);
    }

    // Writing before end makes Node send chunked framing without a length.
    response.write(first);
    response.end(padding + last);
  });

  server.listen(0, "127.0.0.1");
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, "listening");
  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Missing fixture address");
  }

  const read = nativeHistoryReader({
    url: `http://127.0.0.1:${address.port}`,
    headersEnv: {},
  });

  for (const includeLength of [true, false]) {
    declared = includeLength;

    const response = await read(
      { kind: "session", sessionID: session.id },
      AbortSignal.timeout(3000),
    );

    expect(response.status).toBe(200);
    expect(response.body.buffer.byteLength).toBe(
      declared ? length : nativeHistoryBytes,
    );
    expect(Buffer.from(response.body).toString()).toBe(first + last);
  }

  padding = " ".repeat(nativeHistoryBytes);
  await expect(
    read({ kind: "session", sessionID: session.id }, AbortSignal.timeout(3000)),
  ).rejects.toThrow("Native history response exceeds its byte limit");
});

test("the native reader rejects an oversized declared length before pulling the body", async () => {
  let pulled = false;
  let cancelled = false;

  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled = true;
        controller.enqueue(Buffer.from("{}"));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );

  const fetchResponse = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(body, {
      headers: {
        "content-type": "application/json",
        "content-length": String(nativeHistoryBytes + 1),
      },
    }),
  );

  cleanup.push(() => fetchResponse.mockRestore());

  const read = nativeHistoryReader({
    url: "http://127.0.0.1:4096",
    headersEnv: {},
  });

  await expect(
    read({ kind: "session", sessionID: session.id }, AbortSignal.timeout(3000)),
  ).rejects.toThrow("Unusable native history response");
  expect(pulled).toBe(false);
  expect(cancelled).toBe(true);
});

test("the absolute deadline covers incomplete headers and stalled upstream reads", async () => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();

  const native = createServer((_request, response) => {
    response.once("close", cancelled.resolve);
    started.resolve();
  });

  const ready = once(native, "listening");
  native.listen(0, "127.0.0.1");
  cleanup.push(() => {
    native.closeAllConnections();
    native.close();
  });
  await ready;
  const address = native.address();

  if (!address || typeof address === "string") {
    throw new Error("Missing fixture address");
  }

  const { path, expectedGid } = await socketDirectory();

  const listener = await openHistorySocket(
    path,
    nativeHistoryReader({
      url: `http://127.0.0.1:${address.port}`,
      headersEnv: {},
    }),
    { ...ownership, expectedGid },
  );

  cleanup.push(listener.close);

  const headers = raw(path);
  const reading = raw(path);
  await Promise.all([headers.connected, reading.connected]);
  headers.socket.write(`GET ${root} HTTP/1.1\r\nHost:`);

  const trickle = setInterval(() => {
    if (!headers.socket.destroyed) {
      headers.socket.write(" ");
    }
  }, 250);

  cleanup.push(() => clearInterval(trickle));

  reading.socket.write(request(root));
  await started.promise;

  expect(await headers.answer).toHaveLength(0);
  expect(await reading.answer).toHaveLength(0);
  await cancelled.promise;
}, 8000);

test("a ninth connection receives 503 and disconnect and shutdown abort native work", async () => {
  const stop = new AbortController();
  const f = await fixture(stop.signal);
  const started = Promise.withResolvers<void>();
  const cancellation = Promise.withResolvers<void>();

  f.answer(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('{"data":'));
            started.resolve();
          },
          cancel() {
            cancellation.resolve();
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );

  const active = raw(f.path);
  await active.connected;
  active.socket.write(request(root));
  await started.promise;
  const incomplete = Array.from({ length: 7 }, () => raw(f.path));
  await Promise.all(incomplete.map(({ connected }) => connected));

  const excess = await exchange(f.path, request(root));
  expect(excess.status).toBe(503);
  expect(excess.body.toString()).toBe("{}");
  expect(f.calls).toHaveLength(1);

  active.socket.destroy();
  await cancellation.promise;
  incomplete[0]?.socket.destroy();

  f.answer(() => Response.json({ data: [], cursor: {} }));
  expect((await exchange(f.path, request(root))).status).toBe(200);

  const pending = Promise.withResolvers<void>();
  const shutdown = Promise.withResolvers<void>();

  f.answer(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('{"data":'));
            pending.resolve();
          },
          cancel() {
            shutdown.resolve();
          },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );

  const awaitingShutdown = raw(f.path);
  await awaitingShutdown.connected;
  awaitingShutdown.socket.write(request(root));
  await pending.promise;
  stop.abort();
  await expect(once(connect(f.path), "connect")).rejects.toThrow();
  expect(await awaitingShutdown.answer).toHaveLength(0);
  await shutdown.promise;
  await f.listener.close();
  await expect(lstat(f.path)).rejects.toHaveProperty("code", "ENOENT");
});

test("an overload burst fills only two paused rejection slots and sheds the rest", async () => {
  const { path, expectedGid } = await socketDirectory();

  const listener = await openHistorySocket(
    path,
    () => {
      throw new Error("Overload must not reach history");
    },
    { ...ownership, expectedGid },
  );

  cleanup.push(listener.close);

  const active = Array.from({ length: 8 }, () => raw(path));
  await Promise.all(active.map(({ connected }) => connected));

  const rejected = new Set<Socket>();
  const end = Socket.prototype.end;

  const stallReplies = spyOn(Socket.prototype, "end").mockImplementation(
    function (this: Socket, ...args: unknown[]) {
      if (Buffer.isBuffer(args[0])) {
        rejected.add(this);

        return this;
      }

      return Reflect.apply(end, this, args) as Socket;
    },
  );

  try {
    const excess = Array.from({ length: 16 }, () => raw(path));
    await Promise.allSettled(
      excess.map(async ({ connected, socket }) => {
        await connected;
        socket.write(request(root));
      }),
    );

    const replies = await Promise.all(excess.map(({ answer }) => answer));
    const sent = replies.filter((reply) => reply.length > 0);

    expect(sent).toHaveLength(2);
    expect(
      sent.every((reply) => reply.toString().startsWith("HTTP/1.1 503 ")),
    ).toBe(true);
    expect(
      [...rejected].map((socket) => [socket.isPaused(), socket.bytesRead]),
    ).toEqual([
      [true, 0],
      [true, 0],
    ]);
  } finally {
    stallReplies.mockRestore();
  }
});

test("history needs a protected setgid directory and uses the existing bind lifecycle", async () => {
  const { directory, path, parent, expectedGid } = await socketDirectory();
  const read = async () => ({ status: 200, body: Buffer.from("{}") });
  const options = { ...ownership, expectedGid };

  await expect(
    openHistorySocket(join(parent, "missing", "history.sock"), read, options),
  ).rejects.toThrow();
  const link = join(parent, "linked");
  await symlink(directory, link);
  await expect(
    openHistorySocket(join(link, "history.sock"), read, options),
  ).rejects.toThrow("symlink");
  await expect(
    openHistorySocket(path, read, { ...options, expectedGid: expectedGid + 1 }),
  ).rejects.toThrow("unexpected group");
  await expect(
    openHistorySocket(path, read, {
      ...options,
      uid: (process.getuid?.() ?? 0) + 1,
    }),
  ).rejects.toThrow(/not owned|not root or this user/);
  await expect(lstat(`${path}.lock`)).rejects.toHaveProperty("code", "ENOENT");

  await chmod(directory, 0o700);
  await expect(openHistorySocket(path, read, options)).rejects.toThrow("2750");
  await chmod(directory, 0o2750);
  await chmod(parent, 0o777);
  await expect(openHistorySocket(path, read, options)).rejects.toThrow(
    "ancestor",
  );
  await chmod(parent, 0o700);

  for (let attempt = 0; attempt < 2; attempt++) {
    const listener = await openHistorySocket(path, read, options);
    cleanup.push(listener.close);
    const socket = await lstat(path);
    expect(socket.mode & 0o777).toBe(0o660);
    expect(socket.gid).toBe((await lstat(directory)).gid);
    await listener.close();
    await expect(lstat(path)).rejects.toHaveProperty("code", "ENOENT");
  }
});

const setpriv = Bun.which("setpriv");

test.skipIf(
  process.platform !== "linux" || process.getuid?.() !== 0 || !setpriv,
)(
  "Linux socket admission allows its engine UID and denies other engine UIDs",
  async () => {
    const read = async () => ({ status: 200, body: Buffer.from("{}") });
    const engines = [28_401, 28_402];
    const sockets: string[] = [];

    for (const id of engines) {
      const { directory, path, parent } = await socketDirectory();
      await chmod(parent, 0o711);
      await chown(directory, 0, id);
      await chmod(directory, 0o2750);

      const listener = await openHistorySocket(path, read, { expectedGid: id });
      cleanup.push(listener.close);
      sockets.push(path);
      expect((await lstat(path)).gid).toBe(id);
    }

    for (const [index, path] of sockets.entries()) {
      for (const [caller, id] of engines.entries()) {
        const client = Bun.spawn(
          [
            setpriv ?? "setpriv",
            `--reuid=${id}`,
            `--regid=${id}`,
            "--clear-groups",
            process.execPath,
            "-e",
            'try { const response = await fetch("http://history.invalid/api/session", { unix: process.argv[1] }); console.log(response.status); } catch { console.log("denied"); }',
            path,
          ],
          { stdout: "pipe" },
        );

        expect((await new Response(client.stdout).text()).trim()).toBe(
          caller === index ? "200" : "denied",
        );
        expect(await client.exited).toBe(0);
      }
    }

    const { directory, path } = await socketDirectory();
    await chown(directory, 28_401, 28_401);
    await chmod(directory, 0o2750);
    await expect(
      openHistorySocket(path, read, { expectedGid: 28_401 }),
    ).rejects.toThrow("not owned by this user");
    await expect(lstat(`${path}.lock`)).rejects.toHaveProperty(
      "code",
      "ENOENT",
    );
    await chown(directory, 0, 28_401);
    await chmod(directory, 0o2750);
    await expect(
      openHistorySocket(path, read, {
        expectedGid: 28_401,
        lockCommand(lockPath, seconds) {
          const lock = flockCommand(lockPath, seconds);

          return {
            command: "sh",
            args: [
              "-ec",
              'chgrp 28402 "$1"; chmod 2750 "$1"; shift; exec "$@"',
              "test-lock",
              directory,
              lock.command,
              ...lock.args,
            ],
          };
        },
      }),
    ).rejects.toThrow("unexpected group");
    await expect(lstat(path)).rejects.toHaveProperty("code", "ENOENT");
  },
);

function historyTeam(historyAPI: unknown) {
  return Schema.decodeUnknownSync(teamSchema)({
    captain: { id: "operator" },
    crew: [
      { id: "worker", role: "Implementation", permissionProfile: "coding" },
    ],
    historyAPI,
  });
}

test("the socket round-trips an SDK automation ID from list through detail and messages", async () => {
  const f = await fixture();

  const automation = {
    ...session,
    id: runSessionID(ID.create(), 42),
    title: "Periodic report",
  };

  const automationPath = `${root}/${automation.id}`;

  f.answer((incoming) => {
    switch (new URL(incoming.url).pathname) {
      case root:
        return Response.json({ data: [automation], cursor: {} });
      case detail:
        return Response.json({ data: session });
      case automationPath:
        return Response.json({ data: automation });
      case `${automationPath}/message`:
        return Response.json({
          data: [
            {
              id: "msg_automation",
              type: "user",
              time: { created: 1 },
              text: "Periodic report",
            },
          ],
          cursor: {},
        });
      default:
        return Response.json({}, { status: 404 });
    }
  });

  const signal = AbortSignal.timeout(3000);

  const client = await connectHistoryAPI(
    historyTeam({ socketPath: f.path }),
    session,
    signal,
  );

  const history = new CrewHistory({
    sessions: client.session,
    messages: client.message,
    visible: () => true,
  });

  const listed = await history.run({ op: "sessions" }, signal);
  expect(listed).toMatchObject({ sessions: [{ id: automation.id }] });

  const records = await history.run(
    { op: "messages", sessionID: automation.id },
    signal,
  );

  expect(records).toMatchObject({ messages: [{ text: "Periodic report" }] });
  expect(f.calls.map(({ url }) => new URL(url).pathname)).toEqual([
    detail,
    root,
    automationPath,
    `${automationPath}/message`,
  ]);
});

test("socket-only UTF-8 limits report the offending input without sending it", async () => {
  const f = await fixture();
  f.answer((incoming) =>
    Response.json(
      new URL(incoming.url).pathname === detail
        ? { data: session }
        : { data: [], cursor: {} },
    ),
  );
  const signal = AbortSignal.timeout(3000);

  const client = await connectHistoryAPI(
    historyTeam({ socketPath: f.path }),
    session,
    signal,
  );

  const history = new CrewHistory({
    sessions: client.session,
    messages: client.message,
    visible: () => true,
  });

  const query = "é".repeat(101);
  const cursor = "é".repeat(2049);

  await expect(history.run({ op: "sessions", query }, signal)).rejects.toThrow(
    "History socket search exceeds 200 UTF-8 bytes.",
  );
  await expect(history.run({ op: "sessions", cursor }, signal)).rejects.toThrow(
    "History socket cursor exceeds 4096 UTF-8 bytes.",
  );
  await expect(
    client.message.list({ sessionID: session.id, cursor }, { signal }),
  ).rejects.toThrow("History socket cursor exceeds 4096 UTF-8 bytes.");
  await expect(
    client.message.list(
      {
        sessionID: session.id,
        type: query as NonNullable<MessageListInput["type"]>,
      },
      { signal },
    ),
  ).rejects.toThrow("History socket type exceeds 200 UTF-8 bytes.");
  expect(f.calls).toHaveLength(1);

  const direct = await connectHistoryAPI(
    historyTeam({ url: f.url }),
    session,
    signal,
  );

  const directHistory = new CrewHistory({
    sessions: direct.session,
    messages: direct.message,
    visible: () => true,
  });

  await directHistory.run({ op: "sessions", query }, signal);
  await directHistory.run({ op: "sessions", cursor }, signal);
  expect(
    f.calls.map(({ url }) => new URL(url).searchParams.get("search")).at(-2),
  ).toBe(query);
  expect(
    f.calls.map(({ url }) => new URL(url).searchParams.get("cursor")).at(-1),
  ).toBe(cursor);
});

test("the crew socket connector verifies session identity and exposes only the seven reads", async () => {
  const f = await fixture();
  const team = historyTeam({ socketPath: f.path });

  const task = {
    id: "task_sample",
    crewID: "worker",
    originCaptainID: "ses_operator",
    originInputID: null,
    workerSessionID: session.id,
    inputID: "msg_input",
    status: "running" as const,
    result: null,
    released: 0,
    notifying: 0,
  };

  const envelope = {
    taskID: task.id,
    crewID: task.crewID,
    originCaptainID: task.originCaptainID,
    inputID: task.inputID,
  };

  const cursor = "native:second+/=";

  const answer = {
    id: "msg_answer",
    type: "assistant",
    agent: task.crewID,
    finish: "stop",
    time: { created: 2, completed: 3 },
    content: [{ type: "text", text: "Recovered answer" }],
  };

  const input = {
    id: task.inputID,
    type: "user",
    time: { created: 1 },
    text: `Stargate task envelope: ${JSON.stringify(envelope)}`,
    metadata: { [crewMessageMetadataKey]: envelope },
  };

  let repeat = false;

  f.answer((incoming) => {
    const url = new URL(incoming.url);

    switch (url.pathname) {
      case detail:
        return Response.json({ data: session });
      case `${root}/active`:
        return Response.json({ data: {} });
      case `${detail}/message`:
        if (!url.searchParams.has("cursor") || repeat) {
          return Response.json({
            data: [answer],
            cursor: { next: cursor },
          });
        }

        expect(url.searchParams.get("cursor")).toBe(cursor);

        return Response.json({
          data: [input],
          cursor: {},
        });
      default:
        return Response.json({ data: [] });
    }
  });

  const signal = AbortSignal.timeout(3000);
  const client = await connectHistoryAPI(team, session, signal);
  expect(client).not.toHaveProperty("event");
  expect(client.session).not.toHaveProperty("compact");
  expect(client.session.form).not.toHaveProperty("reply");
  expect(client.session.inbox).not.toHaveProperty("cancel");
  expect(
    (await observeExecution(client, session.id, signal)).execution.state,
  ).toBe("idle");
  expect(await readTaskResult(client, task, signal)).toBe("Recovered answer");

  repeat = true;
  await expect(readTaskResult(client, task, signal)).rejects.toThrow(
    "repeated its cursor",
  );
  const calls = f.calls.length;
  await expect(connectHistoryAPI(team, session, signal, true)).rejects.toThrow(
    "direct OpenCode",
  );
  expect(f.calls).toHaveLength(calls);

  await expect(
    connectHistoryAPI(
      team,
      {
        ...session,
        metadata: { stargateCrew: { namespace: "foreign", crewID: "worker" } },
      },
      signal,
    ),
  ).rejects.toThrow("same OpenCode server and caller session");

  const pageCursor = (page: number) => `opaque page ${page}+=/é`;

  const expectedCursors = Array.from({ length: 100 }, (_, i) =>
    i === 0 ? null : pageCursor(i + 1),
  );

  const filler = Array.from({ length: 100 }, (_, i) => ({
    id: `msg_filler_${i}`,
    type: "skill",
    time: { created: 2 },
  }));

  const pageSignal = AbortSignal.timeout(10_000);

  for (const inputPage of [100, 101]) {
    const seen: (string | null)[] = [];
    f.answer((incoming) => {
      const { searchParams } = new URL(incoming.url);
      expect(searchParams.get("limit")).toBe("100");
      seen.push(searchParams.get("cursor"));
      const page = seen.length;
      const data = [...filler];

      if (page === 1) {
        data[0] = answer;
      }

      if (page === inputPage) {
        data[99] = input;
      }

      return Response.json({ data, cursor: { next: pageCursor(page + 1) } });
    });

    const result = readTaskResult(client, task, pageSignal);

    if (inputPage === 100) {
      expect(await result).toBe("Recovered answer");
    } else {
      await expect(result).rejects.toThrow("100 pages, up to 10,000 records");
    }

    expect(seen).toEqual(expectedCursors);
  }
}, 15_000);

function registration(id: string, history?: unknown) {
  return {
    id,
    account: id,
    server: { host: "127.0.0.1", port: 6667, tls: false },
    passwordEnv: `FIXTURE_PASSWORD_${id.toUpperCase()}`,
    channels: [`#${id}`],
    fleetPolicy: {
      role: "captain",
      humanAccounts: ["operator"],
      agentAccounts: ["worker"],
      assignedCheckout: "/workspace",
      capabilities: ["read_code"],
    },
    fleetControl: {
      socketPath: `/run/stargate/${id}/control.sock`,
      statePath: `/var/lib/stargate/${id}.sqlite`,
      targets: [
        {
          id: "worker",
          account: "worker",
          channel: "#worker",
          sessionID: "ses_worker",
        },
      ],
      ...(history !== undefined && { history }),
    },
    backend: {
      type: "opencode",
      url: "http://127.0.0.1:4096",
      directory: "/workspace",
      sessionID: `ses_${id}`,
    },
  };
}

test("history is opt-in and configuration rejects invalid bindings and collisions", () => {
  const decode = Schema.decodeUnknownSync(configSchema);

  const refused = (irc: unknown[]) =>
    Result.isFailure(Schema.decodeUnknownResult(configSchema)({ irc }));

  const path = "/run/stargate/primary/history/history.sock";

  const history = {
    enabled: true,
    scope: "own-engine",
    socketPath: path,
  } as const;

  const primary = registration("primary", history);
  expect(
    decode({ irc: [registration("primary")] }).irc[0]?.fleetControl?.history,
  ).toBeUndefined();

  for (const disabled of [
    {},
    { enabled: false },
    { socketPath: primary.fleetControl.socketPath },
  ]) {
    expect(
      decode({ irc: [registration("primary", disabled)] }).irc[0]?.fleetControl
        ?.history?.enabled,
    ).toBe(false);
  }

  expect(decode({ irc: [primary] }).irc[0]?.fleetControl?.history).toEqual(
    history,
  );

  for (const invalid of [
    { enabled: true, socketPath: path },
    { enabled: true, scope: "own-engine" },
    { ...history, scope: "server" },
    { ...history, socketPath: "history.sock" },
    { ...history, socketPath: "/run/../history.sock" },
    { ...history, socketPath: "/run/history.sock\0" },
    { ...history, socketPath: primary.fleetControl.socketPath },
    { ...history, directory: "/workspace" },
  ]) {
    expect(refused([registration("primary", invalid)])).toBe(true);
  }

  expect(
    refused([
      { ...primary, backend: { ...primary.backend, sessionID: undefined } },
    ]),
  ).toBe(true);

  const sibling = registration("secondary", {
    ...history,
    socketPath: "/run/stargate/secondary/history/history.sock",
  });

  expect(refused([primary, sibling])).toBe(true);

  const separate = {
    ...sibling,
    backend: { ...sibling.backend, url: "http://127.0.0.1:4097" },
  };

  expect(refused([primary, separate])).toBe(false);
  expect(
    refused([
      primary,
      { ...separate, fleetControl: { ...separate.fleetControl, history } },
    ]),
  ).toBe(true);
  expect(() =>
    decode({
      irc: [primary],
      dashboard: true,
      dashboardSocket: { path, groupAccess: true },
    }),
  ).toThrow("startup lock");
});

test("history needs a unique engine across enabled, disabled and unconfigured history bindings", () => {
  const decode = Schema.decodeUnknownSync(configSchema);

  const primary = registration("primary", {
    enabled: true,
    scope: "own-engine",
    socketPath: "/run/stargate/primary/history.sock",
  });

  const sibling = registration("secondary", { enabled: false });
  const { fleetControl: _unused, ...unconfigured } = sibling;

  for (const binding of [sibling, unconfigured]) {
    for (const url of [
      "http://localhost:4096",
      "http://LOCALHOST.:4096",
      "http://127.32.0.2:4096",
      "http://[::1]:4096",
      "http://[::ffff:127.0.0.1]:4096",
      "http://[0:0:0:0:0:FFFF:7FFF:FFFF]:4096",
    ]) {
      const shared = { ...binding, backend: { ...binding.backend, url } };
      expect(() => decode({ irc: [shared, primary] })).toThrow(
        "needs its own OpenCode engine",
      );
      expect(() => decode({ irc: [primary, shared] })).toThrow(
        "needs its own OpenCode engine",
      );
    }
  }

  expect(() =>
    decode({
      irc: [
        {
          ...primary,
          backend: { ...primary.backend, url: "https://Engine.Example.:443" },
        },
        {
          ...sibling,
          backend: { ...sibling.backend, url: "https://engine.example" },
        },
      ],
    }),
  ).toThrow("needs its own OpenCode engine");
  expect(decode({ irc: [registration("primary"), sibling] }).irc).toHaveLength(
    2,
  );
});

test("history checks OpenCode engine origins bound to Slack and Teams officers", () => {
  const decode = Schema.decodeUnknownSync(configSchema);

  const primary = registration("primary", {
    enabled: true,
    scope: "own-engine",
    socketPath: "/run/stargate/primary/history.sock",
  });

  const backend = primary.backend;
  const secondary = "secondary";

  const teams = {
    id: secondary,
    botClientId: "00000000-0000-4000-8000-000000000001",
    tenantId: "00000000-0000-4000-8000-000000000002",
    socketPath: "/run/stargate/secondary/teams.sock",
    access: { users: ["00000000-0000-4000-8000-000000000003"] },
  };

  const subspaceAgents = section("https://subspace.example", [
    captain("primary", { registration: "primary" }),
    captain(secondary, { registration: secondary }),
  ]);

  for (const [channel, entry] of [
    ["bots", bot(secondary)],
    ["teams", teams],
  ] as const) {
    const config = { irc: [primary], subspaceAgents };

    expect(() =>
      decode({ ...config, [channel]: [{ ...entry, backend }] }),
    ).toThrow("needs its own OpenCode engine");
    expect(
      decode({
        ...config,
        [channel]: [
          {
            ...entry,
            backend: { ...backend, url: "http://[::ffff:128.0.0.1]:4096" },
          },
        ],
      })[channel],
    ).toHaveLength(1);
  }
});

test("history allows the owning ship's crew and refuses another ship's crew on its engine", () => {
  const decode = Schema.decodeUnknownSync(configSchema);

  const primary = registration("primary", {
    enabled: true,
    scope: "own-engine",
    socketPath: "/run/stargate/primary/history.sock",
  });

  const secondary = registration("secondary");

  const crew = {
    id: "worker",
    account: "worker",
    passwordEnv: "WORKER_PASSWORD",
    backend: {
      type: "opencode",
      url: primary.backend.url,
      directory: "/workspace",
    },
  };

  const otherShip = {
    ...secondary,
    backend: { ...secondary.backend, url: "http://127.0.0.1:4097" },
    crew: [{ ...crew, channels: secondary.channels }],
  };

  expect(() => decode({ irc: [primary, otherShip] })).toThrow(
    "needs its own OpenCode engine",
  );
  expect(
    decode({
      irc: [{ ...primary, crew: [{ ...crew, channels: primary.channels }] }],
    }).irc[0]?.fleetControl?.history?.enabled,
  ).toBe(true);
  expect(
    decode({ irc: [registration("primary", { enabled: false }), otherShip] })
      .irc[0]?.fleetControl?.history?.enabled,
  ).toBe(false);
});

test("history refuses loopback aliases used by Slack and Teams participant engines", () => {
  const decode = Schema.decodeUnknownSync(configSchema);

  const primary = registration("primary", {
    enabled: true,
    scope: "own-engine",
    socketPath: "/run/stargate/primary/history.sock",
  });

  const slack = bot("secondary");
  const backend = { ...slack.backend, url: "http://127.0.0.1:4097" };
  const participant = { url: "http://[::1]:4096", directory: "/workspace" };

  const configs = [
    {
      bots: [
        {
          ...slack,
          backend,
          participants: {
            users: ["U456"],
            channels: ["C456"],
            backend: participant,
          },
        },
      ],
    },
    {
      teams: [
        {
          id: "secondary",
          botClientId: "00000000-0000-4000-8000-000000000001",
          tenantId: "00000000-0000-4000-8000-000000000002",
          socketPath: "/run/stargate/secondary/teams.sock",
          access: { users: ["00000000-0000-4000-8000-000000000003"] },
          backend,
          participants: {
            users: ["00000000-0000-4000-8000-000000000004"],
            channels: ["19:chat@thread.v2"],
            backend: participant,
          },
        },
      ],
    },
  ];

  for (const config of configs) {
    expect(() => decode({ ...config, irc: [primary] })).toThrow(
      "needs its own OpenCode engine",
    );
    expect(
      decode({ ...config, irc: [registration("primary", { enabled: false })] })
        .irc[0]?.fleetControl?.history?.enabled,
    ).toBe(false);
  }
});

test("a private dashboard does not reserve a startup lock", () => {
  const decode = Schema.decodeUnknownSync(configSchema);
  const dataDirectory = "/run/stargate";

  for (const enabled of [false, true]) {
    const registered = registration("primary", {
      enabled,
      scope: "own-engine",
      socketPath: "/run/stargate/primary/history.sock",
    });

    const irc = [
      {
        ...registered,
        fleetControl: {
          ...registered.fleetControl,
          socketPath: `${dataDirectory}/dashboard.sock.lock`,
        },
      },
    ];

    expect(
      decode({ dashboard: true, dataDirectory, irc }).irc[0]?.fleetControl
        ?.history?.enabled,
    ).toBe(enabled);
  }
});

test("socket reservations are inert with history disabled", () => {
  const decode = Schema.decodeUnknownSync(configSchema);
  const registered = registration("primary", { enabled: false });

  expect(
    decode({
      dashboard: true,
      dashboardSocket: {
        path: `${registered.fleetControl.socketPath}.lock`,
        groupAccess: true,
      },
      irc: [registered],
    }).irc[0]?.fleetControl?.history?.enabled,
  ).toBe(false);
});

test("a relative data directory reserves the private dashboard next to its config file", async () => {
  const { parent } = await socketDirectory();
  const file = join(parent, "config.json");
  const dataDirectory = "data";

  const config = {
    dashboard: true,
    dataDirectory,
    irc: [
      registration("primary", {
        enabled: true,
        scope: "own-engine",
        socketPath: join(parent, dataDirectory, "dashboard.sock"),
      }),
    ],
  };

  await writeFile(file, JSON.stringify(config));
  await expect(loadConfig(file)).rejects.toThrow("startup lock");
  await expect(readConfiguration(file)).rejects.toThrow();
  await expect(readConfiguration(file, true)).rejects.toThrow();

  const irc = [
    registration("primary", {
      enabled: true,
      scope: "own-engine",
      socketPath: join(process.cwd(), dataDirectory, "dashboard.sock"),
    }),
  ];

  await writeFile(file, JSON.stringify({ ...config, irc }));
  expect((await loadConfig(file)).dataDirectory).toBe(
    join(parent, dataDirectory),
  );
  expect((await readConfiguration(file)).dataDirectory).toBe(dataDirectory);
});

test("history reserves the operator Fleet API socket and lock beside the config file", async () => {
  const { parent } = await socketDirectory();
  const file = join(parent, "config.json");
  const dataDirectory = "data";

  for (const name of ["api.sock", "api.sock.lock"]) {
    const socketPath = join(parent, dataDirectory, name);
    const history = { enabled: true, scope: "own-engine", socketPath };
    const api = { listen: "unix" };
    const config = { dataDirectory, api };

    await writeFile(
      file,
      JSON.stringify({
        ...config,
        irc: [registration("primary", history)],
      }),
    );
    await expect(loadConfig(file)).rejects.toThrow("startup lock");

    await writeFile(
      file,
      JSON.stringify({
        ...config,
        api: { listen: ":8000" },
        irc: [registration("primary", history)],
      }),
    );
    expect(
      (await loadConfig(file)).irc[0]?.fleetControl?.history?.enabled,
    ).toBe(true);

    await writeFile(
      file,
      JSON.stringify({
        ...config,
        irc: [registration("primary", { ...history, enabled: false })],
      }),
    );
    expect(
      (await loadConfig(file)).irc[0]?.fleetControl?.history?.enabled,
    ).toBe(false);
  }
});

test("configured officer socket paths and their startup locks share one reservation check", () => {
  const decode = Schema.decodeUnknownSync(configSchema);
  const path = "/run/stargate/primary/history.sock";

  const make = (socketPath: string) =>
    registration("primary", {
      enabled: true,
      scope: "own-engine",
      socketPath,
    });

  for (const [history, other] of [
    [path, `${path}.lock`],
    [`${path}.lock`, path],
  ] as const) {
    const primary = make(history);
    const dashboard = { path: other, groupAccess: true };

    const control = {
      ...primary,
      fleetControl: { ...primary.fleetControl, socketPath: other },
    };

    expect(() =>
      decode({ irc: [primary], dashboard: true, dashboardSocket: dashboard }),
    ).toThrow("startup lock");
    expect(() => decode({ irc: [control] })).toThrow("startup lock");

    const subspaceAgents = section("https://subspace.example", [
      captain("primary", { socketPath: other }),
    ]);

    expect(() => decode({ irc: [primary], subspaceAgents })).toThrow(
      "startup lock",
    );
  }

  const subspaceAgents = section("https://subspace.example", [
    captain("primary", { socketPath: "/run/stargate/primary/subspace.sock" }),
  ]);

  expect(() =>
    decode({
      irc: [make("/run/stargate/primary/fleet-api.sock.lock")],
      subspaceAgents,
    }),
  ).toThrow("startup lock");
});
