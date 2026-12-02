// Adapted from CFP Starfleet Teams 0.4.0; transport logic is independent of Claude Code.
import type { IncomingMessage, Server, ServerResponse } from "node:http";

export class BodyTooLargeError extends Error {}

/** Join the data fields from a single server-sent event. */
export function sseEventData(block: string) {
  const data = block
    .split(/\r\n|[\r\n]/u)
    .filter((line) => line === "data" || line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /u, ""))
    .join("\n");

  return data || undefined;
}

function* responseMessages(
  raw: string,
  contentType: string | null | undefined,
) {
  if (
    contentType?.split(";", 1)[0]?.trim().toLowerCase() !== "text/event-stream"
  ) {
    yield raw;

    return;
  }

  const stream = raw.replace(/^\uFEFF/u, "");
  let start = 0;

  // SSE dispatches only after a blank line. Treat CRLF as one line break.
  for (const boundary of stream.matchAll(/(?:\r\n|\r(?!\n)|\n){2}/gu)) {
    const data = sseEventData(stream.slice(start, boundary.index));
    start = boundary.index + boundary[0].length;

    if (data !== undefined) {
      yield data;
    }
  }
}

/** Read the matching JSON-RPC result from a bounded HTTP response body. */
export function jsonRpcResult(
  raw: string,
  contentType: string | null | undefined,
  id: number,
): unknown {
  for (const data of responseMessages(raw, contentType)) {
    let message: unknown;

    try {
      message = JSON.parse(data);
    } catch {
      continue;
    }

    if (
      typeof message === "object" &&
      message !== null &&
      "id" in message &&
      message.id === id &&
      !("method" in message)
    ) {
      if ("error" in message) {
        return undefined;
      }

      if ("result" in message) {
        return message.result;
      }
    }
  }

  return undefined;
}

export function readBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) {
        return;
      }

      size += chunk.length;

      if (size > maxBytes) {
        failed = true;
        reject(new BodyTooLargeError(`request body exceeds ${maxBytes} bytes`));
        req.resume();

        return;
      }

      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    req.on("error", (err) => {
      if (!failed) {
        reject(err);
      }
    });
  });
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body?: unknown,
): void {
  if (res.headersSent) {
    res.end();

    return;
  }

  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

export function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();

      return;
    }

    server.close(() => {
      resolve();
    });
    server.closeAllConnections?.();
  });
}
