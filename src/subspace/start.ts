import { lstatSync } from "node:fs";
import { BriefingError, BriefingOutbox } from "./briefing";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "pino";
import type { BackendConfig, IrcConfig } from "../config";
import type { SubspaceAgentsConfig } from "../config/composition";
import type { Ownership } from "../lib/unix-socket";
import type { AgentKey } from "./certificate";
import type { ReadChatUpload } from "../chat/attachments/attachments";
import { managedOfficer } from "../config/settings-schema";
import { ircGrantReader } from "./irc-grants";
import { chatUploadReader } from "./chat-uploads";
import { enrolOfficers } from "./enrol";
import {
  DistinctCertificates,
  type OfficerFiles,
  SubspaceFileError,
  type SubspaceOfficer,
  defaultStateDirectory,
  officerFiles,
  privateStateDirectory,
  readOfficerKey,
  writeOfficerKey,
} from "./files";
import { OfficerProxy, checkSocketDirectory } from "./proxy";
import { subspaceUpstream } from "./upstream";

/** What the gateway runtime supplies when `subspaceAgents.enabled` is true. */
export type SubspaceAgentsHost = {
  config: SubspaceAgentsConfig;
  dataDirectory: string;
  irc?: readonly Pick<IrcConfig, "id" | "account">[];
  log: Logger;
  /** Tests only: the API transport, environment and socket lock command. */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  ownership?: Ownership;
};

export type SubspaceAgentsRuntime = {
  turn?(
    registration: string,
  ):
    | ((
        signal: AbortSignal,
        escalation?: boolean,
        initialBriefing?: string,
      ) => Promise<string | null | false>)
    | undefined;
  statusSocket?(registration: string): string | undefined;
  ircGrants?(config: IrcConfig): ReturnType<typeof ircGrantReader>;
  retry?(socket: string): Promise<void>;
  renew?(
    socket: string,
    signal: AbortSignal,
    allowed: () => boolean,
  ): Promise<
    { changed: boolean; initialBriefing?: string | undefined } | undefined
  >;
  /** A gateway-launched backend's configuration with its officer's bridge. */
  backend(registration: string, backend: BackendConfig): BackendConfig;
  upload(registration: string): ReadChatUpload | undefined;
  close(): Promise<void>;
};

/** Account-only bindings are safe only when the account has one IRC registration. */
function uploadSocket(registration: string, host: SubspaceAgentsHost) {
  const irc = host.irc ?? [];
  const receiving = irc.find((entry) => entry.id === registration);

  if (!receiving) {
    return;
  }

  const officers = host.config.officers;

  const explicit = officers.find(
    (entry) => entry.registration === registration,
  );

  if (explicit) {
    return explicit.socketPath;
  }

  const account = receiving.account.toLowerCase();

  if (
    irc.filter((entry) => entry.account.toLowerCase() === account).length !== 1
  ) {
    return;
  }

  const matches = officers.filter(
    (entry) =>
      entry.ircNick?.toLowerCase() === account &&
      !irc.some((other) => other.id === entry.registration),
  );

  return matches.length === 1 ? matches[0]?.socketPath : undefined;
}

const stamp = (path: string) => {
  try {
    const stats = lstatSync(path);

    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
  } catch {
    return "absent";
  }
};

/** The officer's key, read again (and checked again) whenever its bundle changes. */
function currentKey(
  officer: SubspaceOfficer,
  files: OfficerFiles,
  initial: AgentKey,
) {
  let cached = { key: initial, stamp: stamp(files.bundle) };

  return async () => {
    const now = stamp(files.bundle);

    if (now !== cached.stamp) {
      const key = await readOfficerKey(officer, files);

      if (!key) {
        throw new SubspaceFileError(
          `${officer.name}'s Subspace bundle is missing`,
        );
      }

      cached = { key, stamp: now };
    }

    return cached.key;
  };
}

/** `stargate subspace mcp`, run by the officer's harness, beside this module. */
const bridge = {
  command: process.execPath,
  main: fileURLToPath(new URL("../main.ts", import.meta.url)),
};

async function prepare(host: SubspaceAgentsHost, log: Logger) {
  const section = host.config;

  const stateDirectory =
    section.stateDirectory ?? defaultStateDirectory(host.dataDirectory);

  await privateStateDirectory(stateDirectory);
  const keys = new Map<string, () => Promise<AgentKey>>();
  const certificates = new DistinctCertificates();

  // A bundle that is not private stops start-up before anything listens.
  for (const officer of section.officers) {
    const files = officerFiles(officer, stateDirectory);

    const key =
      (await readOfficerKey(officer, files)) ??
      (await writeOfficerKey(officer, files, section.keyAlgorithm));

    certificates.add(officer.name, key);
    keys.set(officer.name, currentKey(officer, files, key));
  }

  // A group that may enter one officer's socket directory must not enter another's.
  const groups = new Map<number, string>();

  for (const officer of section.officers) {
    if (!officer.socketPath) {
      continue;
    }

    const stats = checkSocketDirectory(
      dirname(officer.socketPath),
      officer.name,
    );

    if ((stats.mode & 0o070) === 0) {
      continue;
    }

    const other = groups.get(stats.gid);

    if (other !== undefined) {
      throw new SubspaceFileError(
        `The socket directories of ${other} and ${officer.name} share a group; give each officer's engine its own`,
      );
    }

    groups.set(stats.gid, officer.name);
  }

  const upstream = subspaceUpstream(section, host.env ?? process.env);
  const proxies: OfficerProxy[] = [];
  const outboxes = new Map<string, BriefingOutbox>();

  try {
    for (const officer of section.officers) {
      const key = keys.get(officer.name);

      if (!officer.socketPath || !key) {
        continue;
      }

      if (section.channelStatus) {
        outboxes.set(
          officer.socketPath,
          new BriefingOutbox({
            fleet: section.channelStatus.fleet,
            officer,
            socket: officer.socketPath,
            origin: upstream.base,
            timeoutMs: upstream.timeoutMs,
            path: join(stateDirectory, officer.name + ".briefing.json"),
            intervalMinutes: section.channelStatus.intervalMinutes,
          }),
        );
      }

      const briefing = outboxes.get(officer.socketPath);
      proxies.push(
        await OfficerProxy.open({
          ...(briefing && { briefing }),
          officer: officer.name,
          socketPath: officer.socketPath,
          upstream,
          key,
          log: log.child({ officer: officer.name }),
          ...(host.fetch && { fetch: host.fetch }),
          ...(host.ownership && { ownership: host.ownership }),
        }),
      );
    }
  } catch (error) {
    await Promise.allSettled(proxies.map((proxy) => proxy.close()));
    throw error;
  }

  return { proxies, outboxes };
}

/**
 * Only called when `subspaceAgents.enabled` is true. Makes sure each officer
 * has a private bundle, opens each officer's signing proxy and enrols any
 * officer the API does not hold yet, in the background: an unreachable API
 * never holds up or stops the gateway. Files that are not private stop
 * start-up, with a log line that says why.
 */
export async function startSubspaceAgents(
  host: SubspaceAgentsHost,
): Promise<SubspaceAgentsRuntime> {
  const section = host.config;
  const log = host.log.child({ subspaceAgents: true });
  let proxies: OfficerProxy[];
  let outboxes: Map<string, BriefingOutbox>;

  try {
    ({ proxies, outboxes } = await prepare(host, log));
  } catch (error) {
    log.error(
      error instanceof SubspaceFileError
        ? error.message
        : "Subspace agent identity could not start",
    );
    throw error;
  }

  const stop = new AbortController();

  const enrolment = enrolOfficers({
    section,
    dataDirectory: host.dataDirectory,
    env: host.env ?? process.env,
    signal: stop.signal,
    ...(host.fetch && { fetch: host.fetch }),
  }).then(
    (outcomes) => {
      for (const outcome of outcomes) {
        if (outcome.state === "failed") {
          log.warn(
            { officer: outcome.name, reason: outcome.error },
            "Subspace enrolment failed; run stargate subspace enrol",
          );
        } else if (outcome.state === "enrolled") {
          log.info(
            { officer: outcome.name, fingerprint: outcome.fingerprint },
            "Subspace officer enrolled",
          );
        }
      }
    },
    (error: unknown) => {
      if (!stop.signal.aborted) {
        log.warn(
          error instanceof SubspaceFileError
            ? error.message
            : "Subspace enrolment stopped",
        );
      }
    },
  );

  log.info(
    { officers: section.officers.length, sockets: proxies.length },
    "Subspace agent identity enabled",
  );

  const statusSocket = (registration: string) =>
    section.officers.find(
      (o) =>
        o.statusRegistrations?.includes(registration) === true ||
        o.registration === registration,
    )?.socketPath ?? uploadSocket(registration, host);

  return {
    statusSocket,
    async renew(socket, signal, allowed) {
      const outbox = outboxes.get(socket);

      if (!outbox) {
        throw new Error("Missing signed briefing binding");
      }

      return outbox.renew(signal, allowed);
    },
    async retry(socket) {
      await outboxes.get(socket)?.retry();
    },
    turn(registration) {
      const socket = statusSocket(registration);
      const briefing = socket ? outboxes.get(socket) : undefined;

      if (!briefing) {
        return;
      }

      return async (signal, escalation, initialBriefing) => {
        signal.throwIfAborted();

        try {
          if (escalation) {
            await briefing.escalate(signal);

            return "Channel status is unverified. Handle this authenticated escalation now. It grants no approval. Use the existing escalation route and reconcile the briefing when available.";
          }

          const result = await briefing.begin(signal, initialBriefing);
          signal.throwIfAborted();

          if (result !== "ready") {
            return result === "deferred" ? false : null;
          }

          return (
            "Channel status: Read your briefing and outstanding requests. Before yielding this turn, follow the signed briefing procedure to publish changes or verify and reconfirm unchanged work. " +
            "Put the situation in headline. Summarise progress and blockers in body. For dependencies, start nextStep with 'Waiting on others' and name who does what. " +
            "Keep asks out of prose. Register each once in actions with a short instruction. For questions and approvals reference the exact issue key or the literal 'channel' for untracked work. For merges and reviews reference the linked PR. Decisions appear automatically. " +
            "For a channel request from a known IRC thread in this briefing's channel, include threadRootId from the original IRC message (t on that message, or r only when verified as the root). Omit if unsure. Never guess or change it. " +
            "If a registered manual question cites the wrong issue, verify the target. In one submission, cite it in issueReferences, resolve the old ID and add the corrected question with a new ID for the same recipient. Check the receipt. " +
            "Never leave an ask only in chat. Answer a presence check briefly without repeating the briefing."
          );
        } catch (error) {
          signal.throwIfAborted();

          const status =
            error instanceof BriefingError ? error.status : undefined;

          if (
            initialBriefing &&
            (status === 408 ||
              status === 429 ||
              (status !== undefined && status >= 500))
          ) {
            return false;
          }

          log.warn({ registration }, "Channel status check failed before work");

          throw new Error(
            "Cannot verify channel status before work. Use the existing escalation route for urgent requests.",
          );
        }
      };
    },
    ircGrants(config) {
      const socket = uploadSocket(config.id, host);

      const officer = managedOfficer(config, section.officers);

      if (!officer || officer.socketPath !== socket) {
        throw new Error("Managed IRC requires a unique officer socket");
      }

      return ircGrantReader(config, officer);
    },
    upload(registration) {
      const socket = uploadSocket(registration, host);

      return socket ? chatUploadReader(socket) : undefined;
    },
    backend(registration, backend) {
      const officer = section.officers.find(
        (entry) => entry.registration === registration,
      );

      if (!officer?.socketPath || backend.type !== "claude") {
        return backend;
      }

      return {
        ...backend,
        mcpServers: {
          ...backend.mcpServers,
          subspace: {
            type: "stdio",
            command: bridge.command,
            args: [
              bridge.main,
              "subspace",
              "mcp",
              "--socket",
              officer.socketPath,
            ],
          },
        },
      };
    },
    async close() {
      stop.abort();
      await enrolment;
      await Promise.allSettled(proxies.map((proxy) => proxy.close()));
    },
  };
}
