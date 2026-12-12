import { isUtf8 } from "node:buffer";
import {
  type MessageListInput,
  OpenCode,
  type SessionListInput,
} from "@opencode/client";
import { secret } from "../../lib/credentials";
import type { opencodeBackendSchema } from "./config";

type Page = Pick<SessionListInput, "cursor" | "order"> & { limit: number };

export type NativeHistoryRead =
  | { kind: "sessions"; query: Page & Pick<SessionListInput, "search"> }
  | { kind: "active" }
  | {
      kind: "messages";
      sessionID: string;
      query: Page & { type?: string | undefined };
    }
  | { kind: "session" | "inbox" | "form" | "permission"; sessionID: string };

export type NativeHistoryResponse = { status: number; body: Uint8Array };

export const nativeHistoryBytes = 16 * 1024 * 1024;
const upstreamErrors = new Set([400, 401, 403, 404, 429]);

async function boundedJSON(response: Response, signal: AbortSignal) {
  const media = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
  const declaredLength = response.headers.get("content-length");

  const length =
    declaredLength !== null && /^\d+$/.test(declaredLength)
      ? Number(declaredLength)
      : undefined;

  if (
    !response.body ||
    !/^application\/(?:json|[^\s;]+\+json)$/i.test(media ?? "") ||
    (length !== undefined && length > nativeHistoryBytes)
  ) {
    await response.body?.cancel();
    throw new Error("Unusable native history response");
  }

  // Fetch may decompress the body, while the length still counts wire bytes.
  const encoding = response.headers.get("content-encoding")?.toLowerCase();
  const capacity = !encoding || encoding === "identity" ? length : undefined;
  const body = Buffer.allocUnsafeSlow(capacity ?? nativeHistoryBytes);
  const reader = response.body.getReader();
  let size = 0;

  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();

      if (chunk.done) {
        return body.subarray(0, size);
      }

      if (size + chunk.value.byteLength > body.length) {
        throw new Error("Native history response exceeds its byte limit");
      }

      body.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function readPage(
  client: ReturnType<typeof OpenCode.make>,
  read: NativeHistoryRead,
  signal: AbortSignal,
) {
  const request = { signal };

  switch (read.kind) {
    case "sessions":
      return client.session.list(read.query, request);
    case "active":
      return client.session.active(request);
    case "session":
      return client.session.get({ sessionID: read.sessionID }, request);
    case "inbox":
      return client.session.inbox.list({ sessionID: read.sessionID }, request);
    case "form":
      return client.session.form.list({ sessionID: read.sessionID }, request);
    case "permission":
      return client.permission.list({ sessionID: read.sessionID }, request);
    case "messages":
      return client.message.list(
        {
          ...read.query,
          sessionID: read.sessionID,
          // OpenCode owns the meaning of this bounded filter, including new types.
          type: read.query.type as MessageListInput["type"],
        },
        request,
      );
  }
}

export function nativeHistoryReader(
  config: Pick<typeof opencodeBackendSchema.Type, "url" | "headersEnv">,
  env = process.env,
) {
  const baseUrl = config.url;

  const headers = {
    ...Object.fromEntries(
      Object.entries(config.headersEnv).map(([name, reference]) => [
        name.toLowerCase(),
        secret(reference, env),
      ]),
    ),
    accept: "application/json",
  };

  return async (read: NativeHistoryRead, signal: AbortSignal) => {
    let native: NativeHistoryResponse | undefined;

    // The SDK unwraps several envelopes. Keep the original bytes at the
    // Transport boundary, after applying the cap and before SDK decoding.
    const client = OpenCode.make({
      baseUrl,
      headers,
      fetch: Object.assign(
        async (url: URL | RequestInfo, init?: RequestInit) => {
          const response = await fetch(url, {
            ...init,
            signal,
            redirect: "error",
          });

          if (response.status !== 200) {
            const status = upstreamErrors.has(response.status)
              ? response.status
              : 502;

            native = { status, body: Buffer.from("{}") };
            await response.body?.cancel();
            throw new Error("OpenCode history read failed");
          }

          const body = await boundedJSON(response, signal);

          if (!isUtf8(body)) {
            throw new Error("Invalid native history encoding");
          }

          native = { status: response.status, body };

          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(body);
                controller.close();
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        },
        { preconnect: fetch.preconnect },
      ),
    });

    try {
      const value = await readPage(client, read, signal);

      if (
        (read.kind === "sessions" || read.kind === "messages") &&
        (!("data" in value) ||
          !Array.isArray(value.data) ||
          value.data.length > read.query.limit)
      ) {
        throw new Error("Unusable native history page");
      }
    } catch (error) {
      if (!native || native.status === 200) {
        throw error;
      }
    }

    signal.throwIfAborted();

    if (!native) {
      throw new Error("Missing native history response");
    }

    return native;
  };
}
