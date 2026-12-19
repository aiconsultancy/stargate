import {
  lstat,
  open,
  readFile,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Result, Schema } from "effect";
import { type CommandRunner, StepError } from "../exec";

export type PathStat = {
  dev: number;
  ino: number;
  mode: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};

export type CandidateBunInput = {
  runner: CommandRunner;
  signal: AbortSignal;
  gatewayUnit?: string;
  bunVersion?: string;
  /** Managed Stargate install root whose `current` switch must not affect the gateway Bun path. */
  releaseRoot?: string;
  /** Fake `/proc` root for tests; production uses Linux `/proc`. */
  procRoot?: string;
  /** Test seam for inspecting path entries (e.g., bind-mount inode aliases); defaults to `lstat`. */
  lstatEntry?: (path: string) => Promise<PathStat | null>;
};

const candidateEnginesSchema = Schema.Struct({
  engines: Schema.optional(
    Schema.Struct({
      bun: Schema.optional(Schema.String),
    }),
  ),
});

const bunBinaryPattern = /^bun(?:-\d+(?:\.\d+)*(?:-[0-9a-z.-]+)?)?(?:\.exe)?$/i;

/** ELF and Mach-O (32/64-bit, big/little-endian) executable magic headers. */
const nativeBinaryMagics = new Set([
  0x7f_45_4c_46, 0xfe_ed_fa_ce, 0xce_fa_ed_fe, 0xfe_ed_fa_cf, 0xcf_fa_ed_fe,
]);

const systemdUnitPathPattern =
  /^\/org\/freedesktop\/systemd1\/unit\/[A-Za-z0-9_]+$/;

const busctlLoadUnitSchema = Schema.Struct({
  type: Schema.Literal("o"),
  data: Schema.Tuple([Schema.String]),
});

const busctlPidSchema = Schema.Struct({
  type: Schema.Literal("u"),
  data: Schema.Tuple([Schema.Number]),
});

const mountNamespacePattern = /^mnt:\[\d+\]$/;

const busctlExecStartSchema = Schema.Struct({
  type: Schema.Literal("a(sasbttttuii)"),
  data: Schema.Array(Schema.Array(Schema.Unknown)),
});

const busctlServicePropertiesSchema = Schema.Struct({
  type: Schema.Literal("a{sv}"),
  data: Schema.Tuple([
    Schema.Record(
      Schema.String,
      Schema.Struct({ type: Schema.String, data: Schema.Unknown }),
    ),
  ]),
});

const requiredMountDefaults = {
  RootDirectory: "",
  RootImage: "",
  BindPaths: "array",
  BindReadOnlyPaths: "array",
  TemporaryFileSystem: "array",
} as const;

const optionalMountDefaults = {
  RootMStack: "",
  MountImages: "array",
  ExtensionImages: "array",
  ExtensionDirectories: "array",
} as const;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseUnitObjectPath(stdout: string): string | undefined {
  const decoded = Schema.decodeUnknownResult(busctlLoadUnitSchema)(
    parseJson(stdout),
  );

  if (Result.isFailure(decoded)) {
    return;
  }

  const [unitPath] = decoded.success.data;

  if (!systemdUnitPathPattern.test(unitPath)) {
    return;
  }

  return unitPath;
}

function isEmptyMountProperty(value: unknown, kind: "" | "array"): boolean {
  return kind === ""
    ? value === ""
    : Array.isArray(value) && value.length === 0;
}

function hasMountRemapping(
  props: Readonly<Record<string, { readonly data: unknown }>>,
): boolean {
  for (const [key, kind] of Object.entries(requiredMountDefaults)) {
    if (!isEmptyMountProperty(props[key]?.data, kind)) {
      return true;
    }
  }

  for (const [key, kind] of Object.entries(optionalMountDefaults)) {
    if (key in props && !isEmptyMountProperty(props[key]?.data, kind)) {
      return true;
    }
  }

  return false;
}

function parseManagerPid(stdout: string): number | undefined {
  const decoded = Schema.decodeUnknownResult(busctlPidSchema)(
    parseJson(stdout),
  );

  if (Result.isFailure(decoded)) {
    return;
  }

  const [pid] = decoded.success.data;

  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }

  return pid;
}

/** All `/` mount IDs in preorder; entry 0 is the process's exact `fs->root.mnt` ID. */
function parseRootMountIds(mountinfo: string): string[] {
  const rootMountIds: string[] = [];

  for (const line of mountinfo.split("\n")) {
    const fields = line.split(" ");

    if (
      fields.length >= 6 &&
      fields[4] === "/" &&
      /^\d+$/.test(fields[0] ?? "")
    ) {
      rootMountIds.push(fields[0] ?? "");
    }
  }

  return rootMountIds;
}

function isInsideDirectory(path: string, directory: string): boolean {
  const normalized = directory === "/" ? "/" : directory.replace(/\/+$/, "");

  return (
    path === normalized ||
    (normalized === "/"
      ? path.startsWith("/")
      : path.startsWith(`${normalized}/`))
  );
}

type PathIdentity = { dev: number; ino: number };

function hasForbiddenIdentity(
  info: PathIdentity,
  forbiddenIds: readonly PathIdentity[],
): boolean {
  return forbiddenIds.some(
    (entry) => entry.dev === info.dev && entry.ino === info.ino,
  );
}

async function collectForbiddenIdentities(
  releaseRoot: string,
): Promise<PathIdentity[]> {
  const candidates = await Promise.all([
    stat(releaseRoot).catch(() => null),
    stat(join(releaseRoot, "releases")).catch(() => null),
    lstat(join(releaseRoot, "current")).catch(() => null),
    stat(join(releaseRoot, "current")).catch(() => null),
  ]);

  const ids: PathIdentity[] = [];

  for (const entry of candidates) {
    if (entry && !hasForbiddenIdentity(entry, ids)) {
      ids.push({ dev: entry.dev, ino: entry.ino });
    }
  }

  return ids;
}

async function resolveOutsideReleaseRoot(
  executable: string,
  releaseRoots: readonly string[],
  forbiddenIds: readonly PathIdentity[],
  inspectPath: (path: string) => Promise<PathStat | null>,
): Promise<string | undefined> {
  if (executable.endsWith("/")) {
    return;
  }

  const forbidden = (path: string) =>
    releaseRoots.some((root) => isInsideDirectory(path, root));

  let current = "/";
  const pending = executable.split("/").filter((part) => part.length > 0);
  let symlinks = 0;

  while (pending.length > 0) {
    const part = pending.shift();

    if (!part || part === ".") {
      continue;
    }

    if (part === "..") {
      current = dirname(current);
      continue;
    }

    current = current === "/" ? `/${part}` : `${current}/${part}`;

    if (forbidden(current)) {
      return;
    }

    const info = await inspectPath(current);

    if (!info || hasForbiddenIdentity(info, forbiddenIds)) {
      return;
    }

    if (info.isSymbolicLink()) {
      symlinks++;

      if (symlinks > 40) {
        return;
      }

      const target = await readlink(current).catch(() => null);

      if (!target || (target.endsWith("/") && pending.length === 0)) {
        return;
      }

      const targetParts = target.split("/").filter((seg) => seg.length > 0);
      current = target.startsWith("/") ? "/" : dirname(current);
      pending.unshift(...targetParts);
    }
  }

  return forbidden(current) ? undefined : current;
}

/** Extract the single absolute executable from `org.freedesktop.systemd1.Service` when no mount remapping is active. */
function parseGatewayService(stdout: string): string | undefined {
  const decoded = Schema.decodeUnknownResult(busctlServicePropertiesSchema)(
    parseJson(stdout),
  );

  if (Result.isFailure(decoded)) {
    return;
  }

  const [props] = decoded.success.data;

  if (hasMountRemapping(props)) {
    return;
  }

  const privateTmpProp = props["PrivateTmp"];

  if (privateTmpProp !== undefined && privateTmpProp.data !== false) {
    return;
  }

  const protectHomeProp = props["ProtectHome"];

  if (
    protectHomeProp !== undefined &&
    protectHomeProp.data !== "no" &&
    protectHomeProp.data !== "read-only"
  ) {
    return;
  }

  const execStart = Schema.decodeUnknownResult(busctlExecStartSchema)(
    props["ExecStart"],
  );

  if (Result.isFailure(execStart) || execStart.success.data.length !== 1) {
    return;
  }

  const [entry] = execStart.success.data;
  const executable = entry?.[0];

  if (typeof executable !== "string" || !executable.startsWith("/")) {
    return;
  }

  return executable;
}

async function resolveVerifiedBunBinary(
  executable: string,
  releaseRoot?: string,
  lstatEntry?: (path: string) => Promise<PathStat | null>,
): Promise<string | undefined> {
  if (!bunBinaryPattern.test(basename(executable))) {
    return;
  }

  const inspectPath =
    lstatEntry ?? ((path: string) => lstat(path).catch(() => null));

  const forbiddenRoots: string[] = [];
  let forbiddenIds: PathIdentity[] = [];

  if (releaseRoot) {
    const rawRoot = resolve(releaseRoot);
    forbiddenRoots.push(rawRoot);
    const realRoot = await realpath(rawRoot).catch(() => null);

    if (realRoot && realRoot !== rawRoot) {
      forbiddenRoots.push(realRoot);
    }

    forbiddenIds = await collectForbiddenIdentities(rawRoot);
  }

  const resolved = await resolveOutsideReleaseRoot(
    executable,
    forbiddenRoots,
    forbiddenIds,
    inspectPath,
  );

  if (!resolved || !bunBinaryPattern.test(basename(resolved))) {
    return;
  }

  const [canonical, directInfo, info] = await Promise.all([
    realpath(executable).catch(() => null),
    stat(executable).catch(() => null),
    lstat(resolved).catch(() => null),
  ]);

  if (
    canonical !== resolved ||
    !directInfo ||
    !info?.isFile() ||
    directInfo.dev !== info.dev ||
    directInfo.ino !== info.ino ||
    (info.mode & 0o111) === 0
  ) {
    return;
  }

  const file = await open(resolved, "r").catch(() => null);

  if (!file) {
    return;
  }

  try {
    const header = new Uint8Array(4);
    const { bytesRead } = await file.read(header, 0, 4, 0);

    if (bytesRead < 4) {
      return;
    }

    const magic = new DataView(header.buffer).getUint32(0, false);

    if (!nativeBinaryMagics.has(magic)) {
      return;
    }
  } finally {
    await file.close();
  }

  return resolved;
}

async function verifySameMountContext(input: CandidateBunInput): Promise<void> {
  input.signal.throwIfAborted();

  const manager = await input.runner.run(
    [
      "busctl",
      "--user",
      "--json=short",
      "call",
      "org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus",
      "GetConnectionUnixProcessID",
      "s",
      "org.freedesktop.systemd1",
    ],
    { timeoutMs: 5000 },
  );

  const managerPid =
    manager.code === 0 ? parseManagerPid(manager.stdout) : undefined;

  if (!managerPid) {
    throw new StepError("migration-required");
  }

  const proc = input.procRoot ?? "/proc";

  const [
    selfMountNs,
    managerMountNs,
    selfRoot,
    managerRoot,
    selfMountinfo,
    managerMountinfo,
  ] = await Promise.all([
    readlink(join(proc, "self", "ns", "mnt")).catch(() => null),
    readlink(join(proc, String(managerPid), "ns", "mnt")).catch(() => null),
    stat(join(proc, "self", "root")).catch(() => null),
    stat(join(proc, String(managerPid), "root")).catch(() => null),
    readFile(join(proc, "self", "mountinfo"), "utf8").catch(() => null),
    readFile(join(proc, String(managerPid), "mountinfo"), "utf8").catch(
      () => null,
    ),
  ]);

  const selfRootMountIds =
    selfMountinfo !== null ? parseRootMountIds(selfMountinfo) : [];

  const managerRootMountIds =
    managerMountinfo !== null ? parseRootMountIds(managerMountinfo) : [];

  const sameRootMounts =
    selfRootMountIds.length > 0 &&
    selfRootMountIds.length === managerRootMountIds.length &&
    selfRootMountIds.every((id, index) => id === managerRootMountIds[index]);

  if (
    !selfMountNs ||
    !managerMountNs ||
    !mountNamespacePattern.test(selfMountNs) ||
    selfMountNs !== managerMountNs ||
    !selfRoot ||
    !managerRoot ||
    selfRoot.dev !== managerRoot.dev ||
    selfRoot.ino !== managerRoot.ino ||
    !sameRootMounts
  ) {
    throw new StepError("migration-required");
  }
}

async function checkGatewayUnitBun(
  input: CandidateBunInput,
  required: string,
): Promise<void> {
  if (!input.gatewayUnit) {
    return;
  }

  await verifySameMountContext(input);
  input.signal.throwIfAborted();

  const loaded = await input.runner.run(
    [
      "busctl",
      "--user",
      "--json=short",
      "call",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "LoadUnit",
      "s",
      input.gatewayUnit,
    ],
    { timeoutMs: 5000 },
  );

  const unitPath =
    loaded.code === 0 ? parseUnitObjectPath(loaded.stdout) : undefined;

  if (!unitPath) {
    throw new StepError("migration-required");
  }

  input.signal.throwIfAborted();

  const shown = await input.runner.run(
    [
      "busctl",
      "--user",
      "--json=short",
      "call",
      "org.freedesktop.systemd1",
      unitPath,
      "org.freedesktop.DBus.Properties",
      "GetAll",
      "s",
      "org.freedesktop.systemd1.Service",
    ],
    { timeoutMs: 5000 },
  );

  const executable =
    shown.code === 0 ? parseGatewayService(shown.stdout) : undefined;

  if (!executable) {
    throw new StepError("migration-required");
  }

  const resolved = await resolveVerifiedBunBinary(
    executable,
    input.releaseRoot,
    input.lstatEntry,
  );

  if (!resolved) {
    throw new StepError("migration-required");
  }

  const currentExecutable = await realpath(process.execPath).catch(
    () => process.execPath,
  );

  if (resolved === currentExecutable && input.bunVersion === undefined) {
    return;
  }

  input.signal.throwIfAborted();

  const probed = await input.runner.run([resolved, "--version"], {
    timeoutMs: 5000,
    inheritEnv: false,
  });

  const version = probed.stdout.trim();

  if (
    probed.code !== 0 ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ||
    !Bun.semver.satisfies(version, required)
  ) {
    throw new StepError("migration-required");
  }
}

/** Fail closed unless both the updater and gateway unit Bun satisfy the candidate's `engines.bun`. */
export async function requireCandidateBun(
  directory: string,
  input: CandidateBunInput,
): Promise<void> {
  const manifest: unknown = await Bun.file(join(directory, "package.json"))
    .json()
    .catch(() => null);

  if (manifest === null) {
    throw new StepError("archive-invalid");
  }

  const decoded = Schema.decodeUnknownResult(candidateEnginesSchema)(manifest);

  if (Result.isFailure(decoded)) {
    throw new StepError("archive-invalid");
  }

  const required = decoded.success.engines?.bun;

  if (required === undefined) {
    return;
  }

  const version = input.bunVersion ?? Bun.version;

  if (!Bun.semver.satisfies(version, required)) {
    throw new StepError("migration-required");
  }

  await checkGatewayUnitBun(input, required);
}
