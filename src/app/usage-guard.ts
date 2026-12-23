import type { Effect } from "effect";
import type { AgentBackend } from "../backends/backend";
import { officerModelID } from "../shared/registration";
import type { Logger } from "pino";
import {
  readQuotaSnapshotFile,
  requireQuotaSnapshotSupport,
} from "../backends/quota/collector-snapshot";
import {
  QuotaReader,
  crewUsageBlock,
  type quotaConfigSchema,
} from "../backends/quota/quota";
import { type BalanceReader, UsageGuard } from "../backends/quota/usage-guard";
import {
  QuotaWatch,
  type UsageGuardConfig,
} from "../backends/quota/quota-watch";
import {
  type BackendConfig,
  type BotConfig,
  type Config,
  type IrcConfig,
  effectiveIrcConfig,
} from "../config";
import { abortable } from "../lib/effect";
import {
  type IrcClient,
  IrcRecipientChanged,
  IrcSendExpired,
  IrcUnavailable,
} from "../transports/irc/client";

export function startUsageGuard(options: {
  config: UsageGuardConfig;
  registrations: readonly IrcConfig[];
  client: Pick<
    IrcClient,
    | "fold"
    | "registered"
    | "inChannel"
    | "verifiedNick"
    | "recipientGuard"
    | "budget"
    | "privmsg"
  >;
  reader: BalanceReader;
  allowed: () => boolean;
  log: Logger;
}): UsageGuard {
  const { config, registrations, client, reader, allowed, log } = options;

  if (!config.stateFile) {
    throw new Error("Usage guard state file is missing");
  }

  const sender = registrations.find((irc) => irc.id === config.sender);

  if (!sender) {
    throw new Error("Usage guard rear admiral registration is missing");
  }

  const server = sender.server;
  const joined = effectiveIrcConfig(sender).channels;

  const same = (left: string, right: string) =>
    client.fold(left) === client.fold(right);

  const targets =
    config.captains ??
    registrations
      .filter(
        (irc) =>
          irc.fleetPolicy?.role === "captain" &&
          irc.server.host === server.host &&
          irc.server.port === server.port &&
          irc.server.tls === server.tls,
      )
      .map((irc) => ({
        account: irc.account,
        channel: irc.fleetChannels?.home ?? irc.channels[0],
      }));

  const recipients = new Set<string>();

  const routes = targets.flatMap(({ account, channel }) => {
    if (!channel || !joined.some((name) => same(name, channel))) {
      log.warn(
        { captain: account, channel },
        "Usage guard rear admiral has no joined ship channel configured for captain",
      );

      return [];
    }

    const key = client.fold(account);

    if (recipients.has(key)) {
      log.warn(
        { captain: account, channel },
        "Usage guard captain is configured more than once",
      );

      return [];
    }

    recipients.add(key);

    return [{ account, channel }];
  });

  if (routes.length === 0) {
    log.warn(
      "Usage guard has no captain ship channels; crew cutoffs remain enabled",
    );
  }

  return new UsageGuard(
    { ...config, stateFile: config.stateFile },
    reader,
    routes,
    async ({ account, channel }, message, signal) => {
      if (!allowed() || !client.registered || !client.inChannel(channel)) {
        throw new Error("Usage guard IRC connection is not ready");
      }

      const nick = await client.verifiedNick(account);
      const recipient = client.recipientGuard(account, nick);
      const text = `@${nick} ${message}`;

      if (Buffer.byteLength(text) > client.budget("PRIVMSG", channel, {})) {
        throw new Error("Usage guard IRC message exceeds the line budget");
      }

      return async () => {
        try {
          await client.privmsg(
            channel,
            text,
            {},
            () =>
              allowed() &&
              !signal.aborted &&
              recipient() &&
              client.inChannel(channel),
          );
        } catch (error) {
          if (
            (error instanceof IrcUnavailable && error.notSent) ||
            error instanceof IrcRecipientChanged ||
            error instanceof IrcSendExpired
          ) {
            return "retry" as const;
          }

          throw error;
        }

        return;
      };
    },
    log,
  );
}

/**
 * Whether this gateway's usage guard pauses the officer's provider, read from
 * the guard's state file as crew starts are. An unknown model is paused by
 * any paused provider. Without an enabled guard nothing is paused.
 */
/**
 * What the runtime binds to an IRC officer's Engineer probe responder: the
 * officer's live-turn model (`officerModelID`), passed explicitly, and the
 * usage guard's pause for that model's provider only, read from the guard's
 * state file as crew starts are. Without a model it binds no echo, so the
 * probe answers `unsupported` without a model call.
 */
export function engineerProbeBackend(
  backend: Pick<AgentBackend, "generateEcho">,
  guard:
    | Pick<NonNullable<Config["usageGuard"]>, "enabled" | "stateFile">
    | undefined,
  config: BackendConfig,
  officerModel: { model: string } | undefined,
) {
  const id = officerModelID(config, officerModel);
  const slash = id?.indexOf("/") ?? -1;

  const model =
    config.type === "opencode" && config.model
      ? config.model
      : id !== undefined && slash > 0 && slash < id.length - 1
        ? { providerID: id.slice(0, slash), id: id.slice(slash + 1) }
        : undefined;

  const stateFile = guard?.enabled ? guard.stateFile : undefined;
  const generateEcho = backend.generateEcho?.bind(backend);

  return {
    echo:
      model &&
      generateEcho &&
      ((prompt: string, expected: string, signal: AbortSignal) =>
        generateEcho(prompt, expected, model, signal)),
    blocked: async () =>
      stateFile !== undefined &&
      id !== undefined &&
      (await crewUsageBlock(stateFile, id)) !== undefined,
  };
}

type Provider = "claude" | "codex";

export function quotaWorkers(
  config: {
    quotaWatch?: Config["quotaWatch"];
    usageGuard?: Config["usageGuard"];
    irc?: Config["irc"];
  },
  log: Logger,
  add: (worker: { key: string; work: Effect.Effect<void> }) => void,
) {
  if (config.usageGuard?.enabled && config.usageGuard.snapshotFile) {
    requireQuotaSnapshotSupport();
  }

  const readers = new Map<string, QuotaReader>();

  const readerFor = (
    proxy: typeof quotaConfigSchema.Type,
    providers: Provider[],
  ) => {
    const key = JSON.stringify([proxy, providers.toSorted()]);
    let reader = readers.get(key);

    if (!reader) {
      reader = new QuotaReader(proxy, Date.now, providers, undefined, log);
      readers.set(key, reader);
    }

    return reader;
  };

  return {
    slack(
      id: string,
      bot: () => BotConfig,
      slack: {
        announce(
          channel: string,
          text: string,
          signal: AbortSignal,
        ): Promise<string>;
      },
      botLog: Logger,
    ) {
      const watcher = config.quotaWatch;

      if (watcher?.report.bot !== id) {
        return;
      }

      const providers = watcher.providers.filter(
        (provider) => provider !== "codex" || !watcher.nativeCodexFile,
      );

      const channel = watcher.report.channel;

      const watch = new QuotaWatch(
        watcher,
        readerFor(watcher.proxy, providers),
        async (text, signal) => {
          if (
            !bot().access.deniedChannels.some(
              (rule) => rule === "*" || rule === channel,
            )
          ) {
            await slack.announce(channel, text, signal);
          }
        },
        botLog,
        Date.now,
        config.usageGuard?.enabled === true,
      );

      add({
        key: `quota:${id}`,
        work: abortable((signal) => watch.work(signal)),
      });
    },
    irc(
      clientFor: (id: string) => IrcClient | undefined,
      allowed: () => boolean,
    ) {
      const guard = config.usageGuard;

      if (!guard?.enabled || !guard.sender) {
        return;
      }

      const client = clientFor(guard.sender);

      if (!client) {
        throw new Error(
          "Usage guard rear admiral IRC connection is unavailable",
        );
      }

      const guardLog = log.child({ usageGuard: guard.sender });

      const providers = (["claude", "codex"] as const).filter(
        (provider) =>
          Object.hasOwn(guard.providers, provider) &&
          (provider !== "codex" || !guard.nativeCodexFile),
      );

      const { snapshotFile, snapshotOwnerUid } = guard;
      let reader: BalanceReader;

      if (snapshotFile && snapshotOwnerUid !== undefined) {
        reader = {
          read: (signal) =>
            readQuotaSnapshotFile(snapshotFile, snapshotOwnerUid, signal),
        };
      } else if (guard.proxy) {
        reader = readerFor(guard.proxy, providers);
      } else {
        throw new Error("Usage guard balance source is missing");
      }

      const watch = startUsageGuard({
        config: guard,
        registrations: config.irc ?? [],
        client,
        reader,
        allowed,
        log: guardLog,
      });

      guardLog.info("Usage guard enabled");

      add({
        key: "usage-guard",
        work: abortable((signal) => watch.work(signal)),
      });
    },
  };
}
