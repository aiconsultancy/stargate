import { chmod, mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { atomicWrite } from "../../automation/maintenance/nightly/files";
import {
  openSnapshotLeaf,
  publishPinnedFile,
  requireQuotaSnapshotSupport,
  withSnapshotPath,
} from "./collector-snapshot";
import {
  type GuardState,
  type QuotaBalanceSnapshot,
  readUsageGuard,
} from "./quota";
import { type UsageGuardConfig, quotaReading } from "./quota-watch";

export type BalanceReader = {
  read(signal: AbortSignal): Promise<QuotaBalanceSnapshot>;
};

type Receipt = GuardState[string];

type Target = { account: string; channel: string };

type Prepare = (
  target: Target,
  message: string,
  signal: AbortSignal,
) => Promise<() => Promise<void | "retry">>;

const defaults = {
  warn: "Stand down extra crew of this kind. Run at most one per ship. Checkpoint and push active work at a safe point.",
  pause:
    "New starts and resumptions are paused. Have active crew finish or checkpoint and push, then stand down. Keep task claims.",
  recover: "Usage is back. Resume saved crew work when ready.",
  reopen:
    "Crew starts and resumptions are available again. Keep at most one crew worker of this kind per ship while quota is low.",
};

function allowMissing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") {
    throw error;
  }
}

const separateStateFile = "Usage guard requires a separate regular state file";

async function readPinnedState(path: string) {
  const file = await openSnapshotLeaf(path).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ELOOP") {
        throw new Error(separateStateFile);
      }

      allowMissing(error);
    },
  );

  if (!file) {
    return;
  }

  try {
    const info = await file.stat();

    if (!info.isFile() || info.nlink > 1) {
      throw new Error(separateStateFile);
    }

    return { state: await readUsageGuard(file), mode: info.mode };
  } finally {
    await file.close();
  }
}

export class UsageGuard {
  private readonly messages = new Map<string, string>();

  public constructor(
    private readonly config: UsageGuardConfig & { stateFile: string },
    private readonly reader: BalanceReader,
    private readonly targets: readonly Target[],
    private readonly prepare: Prepare,
    private readonly log: Pick<Logger, "warn">,
    private readonly now = Date.now,
  ) {}

  private warn(key: string, message: string, fields: Record<string, string>) {
    if (this.messages.get(key) !== message) {
      this.messages.set(key, message);
      this.log.warn(fields, message);
    }
  }

  private async checkStateDirectory(directory: string, path = directory) {
    if (((await stat(path)).mode & 0o001) === 0) {
      this.warn(
        "permissions",
        "Usage guard state directory must be traversable by crew engine users",
        { directory },
      );
    }
  }

  private async prepareDirectState() {
    const { stateFile } = this.config;
    const directory = resolve(dirname(stateFile));
    const created = await mkdir(directory, { recursive: true, mode: 0o755 });

    if (created) {
      for (let path = directory; ; path = dirname(path)) {
        await chmod(path, 0o755);

        if (path === created) {
          break;
        }
      }
    } else {
      await this.checkStateDirectory(directory);
    }

    return (await stat(stateFile).catch(allowMissing))?.mode;
  }

  public async tick(signal: AbortSignal) {
    signal.throwIfAborted();

    let snapshot: QuotaBalanceSnapshot;

    try {
      snapshot = await this.reader.read(signal);
    } catch (error) {
      signal.throwIfAborted();

      if (!this.config.snapshotFile) {
        throw error;
      }

      snapshot = { accounts: [] };
    }

    signal.throwIfAborted();

    const { snapshotFile, stateFile } = this.config;

    if (!snapshotFile) {
      await this.updatePolicy(snapshot, signal);

      return;
    }

    requireQuotaSnapshotSupport();
    const statePath = resolve(stateFile);
    const owner = process.getuid?.();

    if (statePath === snapshotFile || owner === undefined) {
      throw new Error(separateStateFile);
    }

    await withSnapshotPath(
      statePath,
      owner,
      async (path) => {
        await this.checkStateDirectory(dirname(statePath), dirname(path));
        await this.updatePolicy(snapshot, signal, path);
      },
      true,
    );
  }

  private async updatePolicy(
    snapshot: QuotaBalanceSnapshot,
    signal: AbortSignal,
    pinnedPath?: string,
  ) {
    const { stateFile } = this.config;
    const now = this.now();
    const stored = pinnedPath ? await readPinnedState(pinnedPath) : undefined;

    const before = pinnedPath
      ? (stored?.state ?? {})
      : await readUsageGuard(stateFile);

    const after: Record<string, Receipt> = {};
    const observed = new Set<string>();

    const save = (state: GuardState) => {
      const contents = JSON.stringify(state) + "\n";

      return pinnedPath
        ? publishPinnedFile(pinnedPath, contents)
        : atomicWrite(stateFile, contents, 0o644);
    };

    for (const [provider, settings] of Object.entries(this.config.providers)) {
      const previous = Object.hasOwn(before, provider)
        ? before[provider]
        : undefined;

      const reading = await quotaReading(
        snapshot,
        provider,
        this.config.nativeCodexFile,
        now,
        this.config.snapshotMaxAgeMs,
      );

      if (reading.status !== "ok") {
        this.warn(
          provider,
          reading.status === "stale"
            ? "Usage guard quota reading is stale; retaining last verified policy"
            : "Usage guard quota reading unavailable; retaining last verified policy",
          { provider },
        );

        if (previous) {
          after[provider] = {
            ...previous,
            modelPrefixes: settings.modelPrefixes,
          };
        }

        continue;
      }

      if (previous && reading.value.observedAt < previous.observedAt) {
        after[provider] = {
          ...previous,
          modelPrefixes: settings.modelPrefixes,
        };
        this.warn(
          provider,
          "Usage guard received an older quota reading; retaining last verified policy",
          { provider },
        );
        continue;
      }

      this.messages.delete(provider);
      const current = reading.value;

      const limit = settings.limits
        .filter(
          ({ remainingPercent }) =>
            current.remainingPercent <= remainingPercent,
        )
        .toSorted((a, b) => a.remainingPercent - b.remainingPercent)[0];

      const mode = limit?.action ?? "normal";

      const reset =
        previous?.resetAt !== undefined &&
        previous.resetAt !== null &&
        current.observedAt >= previous.resetAt &&
        current.resetAt !== previous.resetAt;

      let notice = previous?.notice ?? null;
      let attempted = previous?.attempted ?? [];

      if (mode !== previous?.mode || reset) {
        notice =
          mode === "normal"
            ? previous && previous.mode !== "normal"
              ? "recover"
              : null
            : mode === "warn" && previous?.mode === "pause"
              ? "reopen"
              : mode;
        attempted = [];
      }

      after[provider] = {
        ...current,
        modelPrefixes: settings.modelPrefixes,
        mode,
        notice,
        attempted,
      };
      observed.add(provider);
    }

    signal.throwIfAborted();

    const mode = pinnedPath ? stored?.mode : await this.prepareDirectState();

    // Publish all cutoffs before touching IRC. Simultaneous crossings cannot
    // Wait on an offline captain before taking effect.
    if (
      JSON.stringify(before) !== JSON.stringify(after) ||
      (mode !== undefined && (mode & 0o777) !== 0o644)
    ) {
      await save(after);
    }

    for (const provider of observed) {
      const receipt = after[provider];

      if (receipt?.notice) {
        await this.notify(provider, receipt, () => save(after), signal);
      }
    }
  }

  private async notify(
    provider: string,
    receipt: Receipt,
    save: () => Promise<void>,
    signal: AbortSignal,
  ) {
    if (!receipt.notice) {
      return;
    }

    const action = receipt.notice;
    const settings = this.config.providers[provider];

    const custom =
      action === "recover"
        ? this.config.recoveryMessage
        : settings?.limits.find((limit) => limit.action === action)?.message;

    const remaining = Number(receipt.remainingPercent.toFixed(2));

    const reset =
      receipt.resetAt === null
        ? "reset unknown"
        : `resets ${new Date(receipt.resetAt).toISOString()}`;

    const name = { claude: "Claude", codex: "Codex" } as Record<string, string>;

    const message = `Usage guard: ${Object.hasOwn(name, provider) ? name[provider] : provider} ${remaining}% remaining (${reset}). ${custom ?? defaults[action]}`;

    for (const target of this.targets) {
      signal.throwIfAborted();
      const account = target.account.toLowerCase();
      const key = `${provider}:${account}`;

      if (receipt.attempted.includes(account)) {
        continue;
      }

      const fields = {
        provider,
        captain: target.account,
        channel: target.channel,
      };

      let send: () => Promise<void | "retry">;

      try {
        send = await this.prepare(target, message, signal);
      } catch {
        signal.throwIfAborted();
        this.warn(
          key,
          "Usage guard captain or ship channel unavailable; will retry",
          fields,
        );
        continue;
      }

      signal.throwIfAborted();
      this.messages.delete(key);
      receipt.attempted = [...receipt.attempted, account];
      await save();

      try {
        if ((await send()) === "retry") {
          receipt.attempted = receipt.attempted.filter(
            (item) => item !== account,
          );
          await save();
          this.warn(key, "Usage guard notice was not sent; will retry", fields);
        }
      } catch {
        this.log.warn(
          fields,
          "Usage guard delivery uncertain; attempt will not be repeated",
        );
      }
    }
  }

  public async work(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.tick(signal);
        this.messages.delete("poll");
      } catch {
        if (!signal.aborted) {
          this.warn(
            "poll",
            "Usage guard could not update its quota policy",
            {},
          );
        }
      }

      await delay(60_000, undefined, { signal }).catch(() => {});
    }
  }
}
