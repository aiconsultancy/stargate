import { randomUUID } from "node:crypto";
import { accessSync, constants, statfsSync } from "node:fs";
import {
  type FileHandle,
  lstat,
  open,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { Schema } from "effect";
import {
  settingsDefault,
  settingsRefine,
  settingsStruct,
} from "../../config/settings-schema";
import {
  QuotaReader,
  maxPluginAccounts,
  pluginQuotaProviderSchema,
  quotaBalanceSnapshotSchema,
  quotaConfigSchema,
  quotaProviderSchema,
} from "./quota";
import { snapshotPath } from "./quota-watch";

const usageCollectorSchema = settingsStruct({
  enabled: Schema.Boolean.pipe(settingsDefault(false)),
  proxy: Schema.optional(quotaConfigSchema),
  snapshotFile: Schema.optional(snapshotPath),
  providers: Schema.optional(
    Schema.UniqueArray(quotaProviderSchema).check(Schema.isMaxLength(2)),
  ),
  pluginProviders: Schema.optional(
    Schema.UniqueArray(
      pluginQuotaProviderSchema.check(
        settingsRefine((id) => id !== "codex" && id !== "claude", {
          message: "Use providers for the reserved IDs codex and claude",
        }),
      ),
    ).check(Schema.isMaxLength(maxPluginAccounts)),
  ),
}).check(
  settingsRefine(
    ({ enabled, proxy, snapshotFile, providers, pluginProviders }) =>
      !enabled ||
      (proxy !== undefined &&
        snapshotFile !== undefined &&
        resolve(proxy.managementKeyFile) !== snapshotFile &&
        providers !== undefined &&
        providers.length + (pluginProviders?.length ?? 0) > 0),
    {
      message:
        "Enabled usageCollector requires proxy, a separate snapshotFile and a provider selection",
    },
  ),
);

export const usageCollectorConfigSchema = settingsStruct({
  usageCollector: Schema.optional(usageCollectorSchema),
});

const maxSnapshotBytes = 128 * 1024;
const projectBalances = Schema.decodeUnknownSync(quotaBalanceSnapshotSchema);

const decodeSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(quotaBalanceSnapshotSchema),
  { onExcessProperty: "error" },
);

class QuotaSnapshotReadError extends Error {}

class QuotaSnapshotPathError extends Error {}

export function requireQuotaSnapshotSupport() {
  if (process.platform === "linux") {
    try {
      accessSync("/proc/self/fd", constants.X_OK);

      const procSuperMagic = 0x9f_a0;

      if (statfsSync("/proc/self/fd").type === procSuperMagic) {
        return;
      }
    } catch {
      // Snapshot operations require descriptor-relative paths through procfs.
    }
  }

  throw new QuotaSnapshotReadError(
    "Quota snapshot mode requires Linux with /proc/self/fd available",
  );
}

async function withSnapshotPath<T>(
  path: string,
  owner: number,
  use: (verifiedPath: string) => Promise<T>,
): Promise<T> {
  if (!isAbsolute(path) || resolve(path) !== path || path === dirname(path)) {
    throw new QuotaSnapshotReadError("Invalid quota snapshot path");
  }

  const directory = dirname(path);
  const ancestors = [directory];

  for (let dir = directory; dir !== dirname(dir); dir = dirname(dir)) {
    ancestors.push(dirname(dir));
  }

  const root = ancestors.pop() ?? "/";

  const flags =
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;

  let parent: FileHandle = await open(root, flags);

  try {
    const verify = async (dir: string) => {
      const info = await parent.stat();

      const pinnedStickyAncestor =
        dir !== directory && (info.mode & 0o1000) !== 0;

      if (
        !info.isDirectory() ||
        (info.uid !== 0 && info.uid !== owner) ||
        ((info.mode & 0o022) !== 0 && !pinnedStickyAncestor)
      ) {
        throw new QuotaSnapshotReadError("Untrusted quota snapshot directory");
      }
    };

    await verify(root);

    for (const dir of ancestors.toReversed()) {
      const previous = parent;

      // Resolve each component from its open, verified parent.
      parent = await open(
        `/proc/self/fd/${previous.fd}/${basename(dir)}`,
        flags,
      );
      await previous.close();
      await verify(dir);
    }

    // Keep the output directory open throughout the read or publication.
    return await use(`/proc/self/fd/${parent.fd}/${basename(path)}`);
  } finally {
    await parent.close();
  }
}

function missingFile(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") {
    throw error;
  }
}

function isFilesystemError(error: unknown) {
  return (
    error instanceof Error &&
    "errno" in error &&
    typeof error.errno === "number"
  );
}

async function assertSeparateSnapshotPath(snapshot: string, other: string) {
  const resolvedOther = await realpath(other).catch(missingFile);

  if (
    snapshot === resolve(other) ||
    snapshot === resolvedOther ||
    (resolvedOther &&
      resolvedOther ===
        (await realpath(snapshot).catch((error: unknown) => {
          if (!isFilesystemError(error)) {
            throw error;
          }
        })))
  ) {
    throw new QuotaSnapshotPathError("Quota snapshot requires a separate file");
  }
}

async function readVerifiedSnapshot(
  path: string,
  owner: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();

  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );

  try {
    const info = await file.stat();

    if (
      !info.isFile() ||
      info.uid !== owner ||
      (info.mode & 0o022) !== 0 ||
      info.nlink > 1 ||
      info.size === 0 ||
      info.size > maxSnapshotBytes
    ) {
      throw new QuotaSnapshotReadError("Invalid quota snapshot file");
    }

    // The extra byte detects growth without making the read unbounded.
    const bytes = Buffer.alloc(info.size + 1);
    let used = 0;

    while (used < bytes.length) {
      signal.throwIfAborted();

      const { bytesRead } = await file.read(
        bytes,
        used,
        bytes.length - used,
        used,
      );

      if (bytesRead === 0) {
        break;
      }

      used += bytesRead;
    }

    if (used !== info.size) {
      throw new QuotaSnapshotReadError(
        "Quota snapshot size changed during read",
      );
    }

    let json: string;

    try {
      json = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, used),
      );
    } catch (error) {
      if (error instanceof TypeError) {
        throw new QuotaSnapshotReadError("Invalid quota snapshot encoding");
      }

      throw error;
    }

    return decodeSnapshot(json);
  } finally {
    await file.close();
  }
}

export async function readQuotaSnapshotFile(
  path: string,
  owner: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  requireQuotaSnapshotSupport();

  try {
    const snapshot = await withSnapshotPath(path, owner, (verifiedPath) =>
      readVerifiedSnapshot(verifiedPath, owner, signal),
    );

    signal.throwIfAborted();

    return snapshot;
  } catch (error) {
    signal.throwIfAborted();

    if (Schema.isSchemaError(error) || isFilesystemError(error)) {
      throw new QuotaSnapshotReadError("Could not read quota snapshot");
    }

    throw error;
  }
}

async function publishSnapshot(
  path: string,
  contents: string,
  signal: AbortSignal,
  checkDestination: () => Promise<void>,
) {
  signal.throwIfAborted();

  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);

  try {
    try {
      await file.writeFile(contents);
      await file.chmod(0o644);
      await file.sync();
    } finally {
      await file.close();
    }

    await checkDestination();
    signal.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function collectUsageSnapshot(
  config: typeof usageCollectorSchema.Type | undefined,
  signal: AbortSignal,
  configPath?: string,
) {
  if (
    !config?.enabled ||
    !config.proxy ||
    !config.snapshotFile ||
    !config.providers
  ) {
    throw new Error(
      "Usage collector requires enabled usageCollector configuration",
    );
  }

  signal.throwIfAborted();
  requireQuotaSnapshotSupport();

  try {
    const { snapshotFile, proxy, providers, pluginProviders } = config;
    const owner = process.getuid?.();

    if (owner === undefined) {
      throw new Error("Usage collector requires a Unix user");
    }

    const protectedFiles = [proxy.managementKeyFile];

    if (configPath) {
      protectedFiles.push(configPath);
    }

    for (const file of protectedFiles) {
      await assertSeparateSnapshotPath(snapshotFile, file);
    }

    const protectedStats = () =>
      Promise.all(
        protectedFiles.map((file) =>
          stat(file, { bigint: true }).catch(missingFile),
        ),
      );

    const original = await protectedStats();

    await withSnapshotPath(snapshotFile, owner, async (path) => {
      const checkDestination = async () => {
        const protectedEntries = [...original, ...(await protectedStats())];
        const previous = await lstat(path, { bigint: true }).catch(missingFile);

        if (!previous) {
          return;
        }

        if (
          protectedEntries.some(
            (info) =>
              info && info.dev === previous.dev && info.ino === previous.ino,
          )
        ) {
          throw new QuotaSnapshotPathError(
            "Quota snapshot requires a separate file",
          );
        }

        if (
          !previous.isFile() ||
          previous.uid !== BigInt(owner) ||
          previous.nlink > 1n
        ) {
          throw new Error("Untrusted quota snapshot destination");
        }
      };

      await checkDestination();

      const reader = new QuotaReader(
        proxy,
        Date.now,
        providers,
        pluginProviders ?? [],
        console,
      );

      const balances = projectBalances(await reader.read(signal));
      const contents = JSON.stringify(balances) + "\n";

      if (Buffer.byteLength(contents) > maxSnapshotBytes) {
        throw new Error("Quota snapshot exceeds its size limit");
      }

      await publishSnapshot(path, contents, signal, checkDestination);
    });
  } catch (error) {
    signal.throwIfAborted();

    if (error instanceof QuotaSnapshotPathError) {
      throw error;
    }

    throw new Error(
      "Could not publish usage snapshot. Check collector paths and permissions.",
    );
  }
}
