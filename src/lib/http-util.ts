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

// The error code and a short description from an error response, where it has them.
export async function readRemoteError(
  res: Response,
): Promise<{ code?: string; detail: string }> {
  try {
    const text = (await res.text()).slice(0, 2000);

    try {
      const body = JSON.parse(text) as Record<string, unknown>;

      const error = body["error"] as
        | Record<string, unknown>
        | string
        | undefined;

      const code =
        typeof error === "string"
          ? error
          : typeof error?.["code"] === "string"
            ? error["code"]
            : undefined;

      const parts = [
        code,
        typeof error === "object" ? error?.["message"] : undefined,
        body["error_description"],
        body["message"],
      ].filter((part) => typeof part === "string" && part !== "");

      return {
        ...(code && { code }),
        detail: parts.length > 0 ? `: ${parts.join(" - ").slice(0, 300)}` : "",
      };
    } catch {
      return { detail: "" };
    }
  } catch {
    return { detail: "" };
  }
}

export const IMDS_TOKEN_ENDPOINT =
  "http://169.254.169.254/metadata/identity/oauth2/token";

export const BOT_FRAMEWORK_RESOURCE = "https://api.botframework.com";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const IMDS_TIMEOUT_MS = 5000;

type FetchFn = typeof fetch;

type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export interface TokenProvider {
  getToken(): Promise<string>;
  invalidate(): void;
}

export class ManagedIdentityTokenProvider implements TokenProvider {
  readonly #clientId: string;
  readonly #fetch: FetchFn;
  readonly #now: () => number;
  readonly #sleep: Sleep;
  readonly #endpoint: string;
  readonly #resource: string;
  #cached: { token: string; expiresAt: number } | undefined;
  #inflight: Promise<string> | undefined;

  public constructor(options: {
    clientId: string;
    fetch?: FetchFn;
    now?: () => number;
    sleep?: Sleep;
    endpoint?: string;
    resource?: string;
  }) {
    this.#clientId = options.clientId;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#endpoint = options.endpoint ?? IMDS_TOKEN_ENDPOINT;
    this.#resource = options.resource ?? BOT_FRAMEWORK_RESOURCE;
  }

  public async getToken(): Promise<string> {
    const cached = this.#cached;

    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.#now()) {
      return cached.token;
    }

    this.#inflight ??= this.#request().finally(() => {
      this.#inflight = undefined;
    });

    return this.#inflight;
  }

  public invalidate(): void {
    this.#cached = undefined;
  }

  async #request(): Promise<string> {
    const url = new URL(this.#endpoint);
    url.searchParams.set("api-version", "2018-02-01");
    url.searchParams.set("resource", this.#resource);
    url.searchParams.set("client_id", this.#clientId);
    let lastError = new Error("IMDS token request was not attempted");

    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await this.#sleep(500 * 2 ** attempt);
      }

      let res: Response;

      try {
        res = await this.#fetch(url, {
          headers: { Metadata: "true" },
          redirect: "error",
          signal: AbortSignal.timeout(IMDS_TIMEOUT_MS),
        });
      } catch (err) {
        lastError = new Error(
          `IMDS token request failed: ${(err as Error).message}`,
        );
        continue;
      }

      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        const token = body["access_token"];

        if (typeof token !== "string" || !token) {
          throw new Error("IMDS returned no access token");
        }

        const expiresOn = Number(body["expires_on"]) * 1000;
        const expiresIn = Number(body["expires_in"]) * 1000;

        const expiresAt =
          expiresOn > 0
            ? expiresOn
            : this.#now() + (expiresIn > 0 ? expiresIn : 10 * 60 * 1000);

        this.#cached = { token, expiresAt };

        return token;
      }

      lastError = new Error(
        `IMDS token request failed: HTTP ${res.status}${(await readRemoteError(res)).detail}`,
      );

      // IMDS asks callers to retry throttling, server errors and identity propagation (404).
      if (!(res.status === 404 || res.status === 429 || res.status >= 500)) {
        break;
      }
    }

    throw lastError;
  }
}
