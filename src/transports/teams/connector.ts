import { readRemoteError } from "../../lib/http-util";
// Adapted from CFP Starfleet Teams 0.4.0; transport logic is independent of Claude Code.
// Outbound side: a Bot Connector token from Azure IMDS for the ship's user-assigned
// Identity, and posts to {serviceUrl}/v3/conversations/{conversationId}/activities.
//
// Accepted risk (contract revision 2026-11-06): IMDS serves any attached identity's
// Token to any local user, so a process on the VM can post to Teams as any ship.
// It cannot forge inbound traffic: inbound tokens must be issued and signed by Bot
// Framework (iss https://api.botframework.com), and an Entra token from IMDS fails
// That check.
import { imageView } from "./inbound-images";
import { serviceUrlBase } from "./service-url";

import type { TokenProvider } from "../../lib/http-util";

export {
  BOT_FRAMEWORK_RESOURCE,
  IMDS_TOKEN_ENDPOINT,
  ManagedIdentityTokenProvider,
} from "../../lib/http-util";

export type { TokenProvider } from "../../lib/http-util";

const CONNECTOR_TIMEOUT_MS = 15_000;

type FetchFn = typeof fetch;

type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Settles with the promise, or rejects as soon as the signal aborts. The underlying
// Work (a shared token request, say) carries on, but this caller stops waiting.
export function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) {
    return promise;
  }

  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// A Bot Connector refusal, with its HTTP status and, where the body gives one, its
// Error code. afterServerError: an earlier try of the same send got a 5xx answer,
// So the activity may have been delivered all the same.
export class ConnectorError extends Error {
  public status: number;
  public code: string | undefined;
  public afterServerError: boolean;
  public constructor(
    message: string,
    status: number,
    code?: string,
    afterServerError = false,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.afterServerError = afterServerError;
  }
}

// Whether a failed send certainly did not deliver its activity: the Bot Connector
// Refused it with a 4xx status, and no earlier try of it got a 5xx answer. Any
// Other failure, such as a timeout, a network error (a lost answer among them) or
// A 5xx answer, leaves it unknown whether the activity was delivered.
export function isDefiniteRefusal(err: unknown): boolean {
  return (
    err instanceof ConnectorError &&
    err.status >= 400 &&
    err.status < 500 &&
    !err.afterServerError
  );
}

// Teams refuses a message over its size limit with HTTP 413 and the error code
// MessageSizeTooBig (see TEAMS_SAFE_MESSAGE_BYTES in teams.ts). Either is taken
// To mean the message was too large, so a smaller one may still go through.
export function isMessageTooLarge(err: unknown): boolean {
  return (
    err instanceof ConnectorError &&
    (err.status === 413 || err.code?.toLowerCase() === "messagesizetoobig")
  );
}

export type OutgoingActivity = {
  type: "message" | "typing";
  text?: string;
  textFormat?: "markdown" | "plain" | "xml";
  attachments?: (
    | {
        contentType: "image/png" | "image/jpeg";
        contentUrl: string;
        name: string;
      }
    | {
        contentType: "application/vnd.microsoft.card.adaptive";
        content: Record<string, unknown>;
        contentUrl?: never;
        name?: never;
      }
  )[];
  replyToId?: string;
  recipient?: { id: string; role: "user" };
  entities?: (
    | {
        type: "streamInfo";
        streamType: "informative" | "final";
        streamId?: string;
        streamSequence?: number;
      }
    | { type: "activityTreatment"; treatment: "targeted" }
  )[];
};

export class ConnectorClient {
  readonly #tokens: TokenProvider;
  readonly #fetch: FetchFn;
  readonly #sleep: Sleep;

  public constructor(options: {
    tokenProvider: TokenProvider;
    fetch?: FetchFn;
    sleep?: Sleep;
  }) {
    this.#tokens = options.tokenProvider;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  public async fetchImage(
    service: string,
    url: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const target = imageView(service, url);

    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const token = await untilAborted(this.#tokens.getToken(), signal);

      const response = await this.#fetch(target, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal,
      });

      if (
        attempt === 0 &&
        (response.status === 401 || response.status === 403)
      ) {
        await response.body?.cancel();
        this.#tokens.invalidate();
        continue;
      }

      return response;
    }
  }

  // Options.signal bounds the whole send, token and retry included.
  public async sendToConversation(
    serviceUrl: string,
    conversationId: string,
    activity: OutgoingActivity,
    options: {
      signal?: AbortSignal;
      retryServerErrors?: boolean;
      replaceActivityId?: string;
    } = {},
  ): Promise<{ id?: string }> {
    // Validate the host before a token is fetched, so it can never be sent elsewhere.
    const base = serviceUrlBase(serviceUrl);
    const activityId = options.replaceActivityId;
    const collection = `${base}/v3/conversations/${encodeURIComponent(conversationId)}/activities`;

    const url = activityId
      ? `${collection}/${encodeURIComponent(activityId)}`
      : collection;

    let afterServerError = false;

    for (let attempt = 0; ; attempt++) {
      const { signal } = options;
      const token = await untilAborted(this.#tokens.getToken(), signal);
      const timeout = AbortSignal.timeout(CONNECTOR_TIMEOUT_MS);

      const res = await this.#fetch(url, {
        method: activityId ? "PUT" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(
          activityId ? { ...activity, id: activityId } : activity,
        ),
        // A redirect would carry the bearer token to a host that was never checked.
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });

      if (res.ok) {
        const text = await res.text();

        try {
          return text ? (JSON.parse(text) as { id?: string }) : {};
        } catch {
          return {};
        }
      }

      if (attempt === 0 && (res.status === 401 || res.status === 403)) {
        await res.body?.cancel().catch(() => {});
        this.#tokens.invalidate();
        continue;
      }

      if (
        attempt === 0 &&
        (res.status === 429 ||
          (res.status >= 500 && options.retryServerErrors !== false))
      ) {
        afterServerError = res.status >= 500;
        await res.body?.cancel().catch(() => {});
        const retryAfter = Number(res.headers.get("retry-after"));
        await untilAborted(
          this.#sleep(retryAfter > 0 ? Math.min(retryAfter, 5) * 1000 : 1000),
          options.signal,
        );
        continue;
      }

      const { code, detail } = await readRemoteError(res);
      throw new ConnectorError(
        `Bot Connector refused the activity: HTTP ${res.status}${detail}`,
        res.status,
        code,
        afterServerError,
      );
    }
  }
}

export type TeamsConversationReference = {
  conversation: string;
  service: string;
  recipient: string;
  user: string;
  personal: number;
  scope: string;
};
