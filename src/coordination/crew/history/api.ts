import { resolve } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import type { CrewSession } from "../execution/engine";
import { HistoryError, type HistorySession } from "./history";
import { CrewError, type Peer } from "../execution/state";
import type { Team } from "../team";

export function historyVisible(
  options: {
    team: Team;
    namespace: string;
    captainDirectory: string;
    projectDirectory: string;
    worktrees: Record<string, string>;
  },
  peer: Peer | null,
  session: HistorySession,
): boolean {
  if (options.team.historyScope === "server") {
    return true;
  }

  const identity = session.metadata?.["stargateCrew"];

  const metadata =
    typeof identity === "object" &&
    identity !== null &&
    !Array.isArray(identity)
      ? identity
      : undefined;

  if (metadata && metadata["namespace"] !== options.namespace) {
    return false;
  }

  const directory = resolve(session.location.directory);

  if (
    !session.parentID &&
    [
      options.team.captain.agent ?? options.team.captain.id,
      options.team.captain.id,
    ].includes(session.agent ?? "") &&
    directory === resolve(options.captainDirectory)
  ) {
    return true;
  }

  if (peer) {
    const worktree = options.worktrees[peer.crewID];

    return (
      !session.parentID &&
      session.id === peer.sessionID &&
      [
        options.team.crew.find(({ id }) => id === peer.crewID)?.agent ??
          peer.crewID,
        peer.crewID,
      ].includes(session.agent ?? "") &&
      !!worktree &&
      directory === resolve(worktree) &&
      metadata?.["namespace"] === options.namespace &&
      metadata["crewID"] === peer.crewID
    );
  }

  const project = resolve(options.projectDirectory);

  return (
    options.team.historyScope === "project" &&
    (directory === project || directory.startsWith(`${project}/`))
  );
}

type HistoryURL = Extract<NonNullable<Team["historyAPI"]>, { url: string }>;

async function directClient(config: HistoryURL | undefined) {
  if (config) {
    const headers = Object.fromEntries(
      Object.entries(config.headersEnv ?? {}).map(([header, name]) => {
        const value = process.env[name];

        if (!value) {
          throw new CrewError(
            "History API authentication environment is missing in the OpenCode service.",
          );
        }

        return [header, value];
      }),
    );

    return OpenCode.make({ baseUrl: config.url, headers });
  }

  const endpoint = await Service.discover();

  if (!endpoint) {
    throw new CrewError(
      "History API unavailable; configure team.historyAPI for this OpenCode server.",
    );
  }

  const headers =
    Service.headers({
      url: endpoint.url,
      ...(endpoint.auth && { auth: endpoint.auth }),
    }) ?? {};

  return OpenCode.make({ baseUrl: endpoint.url, headers });
}

function checkSocketValue(
  field: "search" | "type" | "cursor",
  value: string | undefined,
  limit: number,
) {
  if (value !== undefined && Buffer.byteLength(value) > limit) {
    throw new HistoryError(
      `History socket ${field} exceeds ${limit} UTF-8 bytes.`,
    );
  }
}

function socketClient(socketPath: string) {
  const { session, message, permission } = OpenCode.make({
    baseUrl: "http://history.invalid",
    fetch: Object.assign(
      (url: URL | RequestInfo, init?: RequestInit) =>
        fetch(url, { ...init, unix: socketPath, redirect: "error" }),
      { preconnect: fetch.preconnect },
    ),
  });

  return {
    session: {
      get: session.get,
      list: (async (input, options) => {
        checkSocketValue("search", input?.search, 200);
        checkSocketValue("cursor", input?.cursor, 4096);

        return session.list(input, options);
      }) satisfies typeof session.list,
      active: session.active,
      inbox: { list: session.inbox.list },
      form: { list: session.form.list },
    },
    message: {
      list: (async (input, options) => {
        checkSocketValue("type", input.type, 200);
        checkSocketValue("cursor", input.cursor, 4096);

        return message.list(input, options);
      }) satisfies typeof message.list,
    },
    permission: { list: permission.list },
  };
}

/** Plugins run on the server host; never discover a service on the Slack client. */
export function connectHistoryAPI(
  team: Team,
  caller: CrewSession,
  signal: AbortSignal,
  direct: true,
): Promise<OpenCodeClient>;
export function connectHistoryAPI(
  team: Team,
  caller: CrewSession,
  signal: AbortSignal,
): Promise<OpenCodeClient | ReturnType<typeof socketClient>>;
export async function connectHistoryAPI(
  team: Team,
  caller: CrewSession,
  signal: AbortSignal,
  direct = false,
) {
  try {
    signal.throwIfAborted();
    const config = team.historyAPI;
    const socket = config && "socketPath" in config;

    if (socket && direct) {
      throw new CrewError(
        "This operation requires a direct OpenCode connection.",
      );
    }

    const client = socket
      ? socketClient(config.socketPath)
      : await directClient(config);

    const observed = await client.session.get(
      { sessionID: caller.id },
      { signal },
    );

    if (
      observed.id !== caller.id ||
      observed.agent !== caller.agent ||
      observed.parentID !== caller.parentID ||
      resolve(observed.location.directory) !==
        resolve(caller.location.directory) ||
      JSON.stringify(observed.metadata?.["stargateCrew"]) !==
        JSON.stringify(caller.metadata?.["stargateCrew"])
    ) {
      throw new CrewError(
        "History endpoint must address the same OpenCode server and caller session.",
      );
    }

    return client;
  } catch (error) {
    if (error instanceof CrewError) {
      throw error;
    }

    throw new CrewError(
      "History API connection unconfirmed; check the same OpenCode server and authentication. Raw details withheld.",
    );
  }
}
