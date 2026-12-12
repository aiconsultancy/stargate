import { lstatSync } from "node:fs";
import { STATUS_CODES } from "node:http";
import { type Socket, createServer } from "node:net";
import { Option, Schema } from "effect";
import {
  type NativeHistoryRead,
  type NativeHistoryResponse,
  nativeHistoryBytes,
} from "../../backends/opencode/native-history";
import { settingsDefault, settingsStruct } from "../../config/settings-schema";
import {
  type Ownership,
  listenOnUnixSocket,
  unlinkOwnSocket,
} from "../../lib/unix-socket";

const host = "history.invalid";
const deadlineMs = 5000;
const handlerSlots = 8;
const rejectionSlots = 2;
const rejectionDeadlineMs = 100;
const maxTarget = 8192;
const maxHeaders = 16 * 1024;

// Space for the request-line method, version and framing.
const maxRequest = maxTarget + maxHeaders + 1024;
const token = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const requestLine = new RegExp(`^(${token}) ([^ ]+) HTTP/1\\.[01]$`);
const headerLine = new RegExp(`^(${token}):([\\t\\x20-\\x7e\\x80-\\xff]*)$`);

const sessionPath =
  /^\/api\/session\/(ses_[A-Za-z0-9_-]{1,128})(?:\/(message|inbox|form|permission))?$/;

const queryValue = (max: number) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (value) =>
        Buffer.byteLength(value) <= max &&
        Array.from(value).every((character) => character.charCodeAt(0) >= 32),
    ),
  );

const pageFields = {
  limit: Schema.String.check(Schema.isPattern(/^\d{1,3}$/))
    .pipe(Schema.decodeTo(Schema.NumberFromString))
    .check(Schema.isBetween({ minimum: 1, maximum: 100 }))
    .pipe(settingsDefault(100)),
  cursor: Schema.optional(queryValue(4096)),
  order: Schema.optional(Schema.Literals(["asc", "desc"])),
};

const sessionQuery = Schema.decodeUnknownOption(
  settingsStruct({ ...pageFields, search: Schema.optional(queryValue(200)) }),
);

const messageQuery = Schema.decodeUnknownOption(
  settingsStruct({ ...pageFields, type: Schema.optional(queryValue(200)) }),
);

const decodeQuery = (value: string) =>
  decodeURIComponent(value.replaceAll("+", " "));

function queryPairs(query: string) {
  const pairs = query.split("&");

  if (pairs.length > 4) {
    return;
  }

  const values = new Map<string, string>();

  try {
    for (const pair of pairs) {
      const separator = pair.indexOf("=");

      if (separator <= 0) {
        return;
      }

      const key = decodeQuery(pair.slice(0, separator));

      if (values.has(key)) {
        return;
      }

      values.set(key, decodeQuery(pair.slice(separator + 1)));
    }
  } catch {
    return;
  }

  return Object.fromEntries(values);
}

function historyRead(target: string): NativeHistoryRead | undefined {
  const separator = target.indexOf("?");
  const path = separator === -1 ? target : target.slice(0, separator);

  if (target.includes("#")) {
    return;
  }

  const match = sessionPath.exec(path);
  const sessionID = match?.[1];
  const resource = match?.[2];

  if (path === "/api/session" || (sessionID && resource === "message")) {
    const pairs =
      separator === -1 ? {} : queryPairs(target.slice(separator + 1));

    if (sessionID) {
      const query = messageQuery(pairs);

      return Option.isSome(query)
        ? { kind: "messages", sessionID, query: query.value }
        : undefined;
    }

    const query = sessionQuery(pairs);

    return Option.isSome(query)
      ? { kind: "sessions", query: query.value }
      : undefined;
  }

  if (separator !== -1) {
    return;
  }

  if (path === "/api/session/active") {
    return { kind: "active" };
  }

  if (sessionID) {
    const kind =
      resource === "inbox" || resource === "form" || resource === "permission"
        ? resource
        : "session";

    return { kind, sessionID };
  }

  return undefined;
}

function readRequest(header: string, extraBytes: boolean) {
  const [line = "", ...fields] = header.split("\r\n");
  const parsed = requestLine.exec(line);

  if (!parsed?.[1] || !parsed[2] || /[^\u0021-\u007e]/.test(parsed[2])) {
    return { status: 400 } as const;
  }

  const [, method, target] = parsed;
  let hosts = 0;
  let lengths = 0;
  let hasBody = extraBytes;

  for (const field of fields) {
    const match = headerLine.exec(field);

    if (!match?.[1] || match[2] === undefined) {
      return { status: 400 } as const;
    }

    const name = match[1].toLowerCase();
    const value = match[2].replace(/^[\t ]+|[\t ]+$/g, "");

    if (name === "host") {
      hosts += value === host ? 1 : 2;
    } else if (name === "content-length") {
      lengths++;
      hasBody ||= value !== "0";
    } else if (name === "transfer-encoding") {
      hasBody = true;
    }
  }

  if (method !== "GET") {
    return { status: 405, head: method === "HEAD" } as const;
  }

  if (hosts !== 1 || lengths > 1 || hasBody) {
    return { status: 400 } as const;
  }

  const read = target.length <= maxTarget ? historyRead(target) : undefined;

  return read ? { read } : ({ status: 404 } as const);
}

function reply(
  socket: Socket,
  status: number,
  body: Uint8Array = Buffer.from("{}"),
  head = false,
) {
  socket.write(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Response"}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${body.byteLength}\r\n` +
      "Cache-Control: no-store\r\nConnection: close\r\n\r\n",
  );

  if (head) {
    socket.end();
  } else {
    socket.end(body);
  }
}

type HistorySocketOptions = Ownership & { expectedGid: number };

export async function openHistorySocket(
  path: string,
  read: (
    request: NativeHistoryRead,
    signal: AbortSignal,
  ) => Promise<NativeHistoryResponse>,
  options: HistorySocketOptions,
) {
  const sockets = new Map<Socket, AbortController>();
  const rejections = new Set<Socket>();
  const handlers = new Set<Promise<void>>();
  let accepting = false;

  const server = createServer({ pauseOnConnect: true }, (socket) => {
    socket.on("error", () => {});

    if (!accepting || sockets.size >= handlerSlots) {
      socket.pause();

      if (!accepting || rejections.size >= rejectionSlots) {
        socket.destroy();

        return;
      }

      rejections.add(socket);

      const timer = setTimeout(() => {
        socket.destroy();
      }, rejectionDeadlineMs);

      socket.once("finish", () => {
        // Let the runtime finish shutting down the write side before destroying.
        setImmediate(() => {
          socket.destroy();
        });
      });
      socket.once("close", () => {
        clearTimeout(timer);
        rejections.delete(socket);
      });
      reply(socket, 503);

      return;
    }

    const controller = new AbortController();
    sockets.set(socket, controller);
    socket.once("finish", () => {
      socket.destroy();
    });
    const expires = performance.now() + deadlineMs;

    const timer = setTimeout(() => {
      controller.abort();
      socket.destroy();
    }, deadlineMs);

    let request: Buffer | undefined;
    let used = 0;
    let handler: Promise<void> | undefined;
    let responding = false;

    socket.once("end", () => {
      controller.abort();
    });
    socket.once("close", () => {
      clearTimeout(timer);
      controller.abort();

      if (handler) {
        void handler.then(() => {
          sockets.delete(socket);
        });
      } else {
        sockets.delete(socket);
      }
    });

    socket.on("data", (chunk: Buffer) => {
      if (responding) {
        socket.destroy();

        return;
      }

      request ??= Buffer.alloc(maxRequest);
      const previous = used;
      used += chunk.copy(request, used);

      const end = request
        .subarray(0, used)
        .indexOf("\r\n\r\n", Math.max(0, previous - 3));

      if (end === -1 && used === request.length) {
        responding = true;
        reply(socket, 400);

        return;
      }

      if (end === -1) {
        return;
      }

      responding = true;

      const lineEnd = request.indexOf("\r\n");
      const headerBytes = end + 4 - (lineEnd + 2);

      if (headerBytes > maxHeaders) {
        reply(socket, 400);

        return;
      }

      const parsed = readRequest(
        request.toString("latin1", 0, end),
        previous + chunk.length > end + 4,
      );

      request = undefined;

      if ("status" in parsed) {
        reply(
          socket,
          parsed.status,
          undefined,
          "head" in parsed && parsed.head,
        );

        return;
      }

      handler = (async () => {
        try {
          if (performance.now() >= expires) {
            socket.destroy();

            return;
          }

          const answer = await read(parsed.read, controller.signal);

          if (
            !socket.destroyed &&
            !controller.signal.aborted &&
            performance.now() < expires
          ) {
            if (answer.body.byteLength <= nativeHistoryBytes) {
              reply(socket, answer.status, answer.body);
            } else {
              reply(socket, 502);
            }
          }
        } catch {
          if (
            !socket.destroyed &&
            !controller.signal.aborted &&
            performance.now() < expires
          ) {
            reply(socket, 502);
          }
        }
      })().catch(() => {
        socket.destroy();
      });

      const work = handler;
      handlers.add(work);
      void work.then(() => {
        handlers.delete(work);
      });
    });

    socket.resume();
  });

  const identity = await listenOnUnixSocket(server, path, {
    ...options,
    verifyDirectory(directory) {
      const mode = directory.mode & 0o7777;

      // Darwin inherits the directory group without a setgid directory bit.
      if (
        mode !== 0o2750 &&
        !(process.platform === "darwin" && mode === 0o750)
      ) {
        throw new Error("History socket directory must have mode 2750");
      }

      if (directory.gid !== options.expectedGid) {
        throw new Error("History socket directory has an unexpected group");
      }
    },
  });

  let closing: Promise<void> | undefined;

  const stop = async () => {
    accepting = false;
    options.signal?.removeEventListener("abort", onAbort);

    for (const [socket, controller] of sockets) {
      controller.abort();
      socket.destroy();
    }

    for (const socket of rejections) {
      socket.destroy();
    }

    await new Promise<void>((complete) => {
      server.close(() => {
        complete();
      });
    });
    await Promise.all(handlers);
    unlinkOwnSocket(path, identity, options);
  };

  const close = () => (closing ??= stop());

  const onAbort = () => {
    // The scope finalizer awaits the same close and reports any failure.
    void close().catch(() => {});
  };

  try {
    if (lstatSync(path).gid !== options.expectedGid) {
      throw new Error("History socket did not inherit its directory group");
    }

    options.signal?.throwIfAborted();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    accepting = true;
  } catch (error) {
    await close();
    throw error;
  }

  return { close };
}
