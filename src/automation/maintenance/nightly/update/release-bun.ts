import {
  lstat,
  open,
  readFile,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Result, Schema } from "effect";
import { type CommandRunner, StepError } from "../exec";

export type CandidateBunInput = {
  runner: CommandRunner;
  signal: AbortSignal;
  gatewayUnit?: string;
  bunVersion?: string;
  /** Managed Stargate install root whose `current` switch must not affect the gateway Bun path. */
  releaseRoot?: string;
  /** Fake `/proc` root for tests; production uses Linux `/proc`. */
  procRoot?: string;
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

const requiredUnitDefaults = {
  RootDirectory: "",
  RootImage: "",
  BindPaths: "array",
  BindReadOnlyPaths: "array",
  TemporaryFileSystem: "array",
  InaccessiblePaths: "array",
  ExecStartPre: "array",
  ExecStop: "array",
  ExecStopPost: "array",
} as const;

const optionalUnitDefaults = {
  RootMStack: "",
  MountImages: "array",
  ExtensionImages: "array",
  ExtensionDirectories: "array",
  NoExecPaths: "array",
  ExecPaths: "array",
  PrivateTmpEx: "no",
  ExecCondition: "array",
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

function isEmptyMountProperty(
  value: unknown,
  kind: "" | "no" | "array",
): boolean {
  if (kind === "array") {
    return Array.isArray(value) && value.length === 0;
  }

  return value === kind;
}

function hasDisallowedServiceDirectives(
  props: Readonly<Record<string, { readonly data: unknown }>>,
): boolean {
  for (const [key, kind] of Object.entries(requiredUnitDefaults)) {
    if (!isEmptyMountProperty(props[key]?.data, kind)) {
      return true;
    }
  }

  for (const [key, kind] of Object.entries(optionalUnitDefaults)) {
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

type MountEntry = {
  mountId: string;
  parentId: string;
  dev: string;
  mntRoot: string;
  mountPoint: string;
  fsType: string;
};

const forbiddenSystemRoots = [
  "/proc",
  "/dev",
  "/sys",
  "/lib/modules",
  "/usr/lib/modules",
] as const;

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, oct: string) =>
    String.fromCharCode(Number.parseInt(oct, 8)),
  );
}

function parseMountInfo(mountinfo: string): MountEntry[] | undefined {
  const entries: MountEntry[] = [];

  for (const line of mountinfo.split("\n")) {
    const trimmed = line.trim();

    if (!trimmed) {
      continue;
    }

    const fields = trimmed.split(" ");
    const separator = fields.indexOf("-", 6);

    if (separator < 6 || fields.length < separator + 3) {
      return;
    }

    const mountId = fields[0] ?? "";
    const parentId = fields[1] ?? "";
    const dev = fields[2] ?? "";
    const mntRoot = unescapeMountPath(fields[3] ?? "");
    const mountPoint = unescapeMountPath(fields[4] ?? "");
    const fsType = fields[separator + 1] ?? "";

    if (
      !/^\d+$/.test(mountId) ||
      !/^\d+$/.test(parentId) ||
      !/^\d+:\d+$/.test(dev) ||
      mntRoot.length === 0 ||
      !mountPoint.startsWith("/") ||
      fsType.length === 0
    ) {
      return;
    }

    entries.push({ mountId, parentId, dev, mntRoot, mountPoint, fsType });
  }

  return entries;
}

/** All `/` mount IDs in preorder from parsed `mountinfo`. */
function rootMountIdsOf(mounts: readonly MountEntry[]): string[] {
  const ids: string[] = [];

  for (const entry of mounts) {
    if (entry.mountPoint === "/") {
      ids.push(entry.mountId);
    }
  }

  return ids;
}

type MountTree = {
  baseRoot: MountEntry;
  childrenByParent: Map<string, MountEntry[]>;
};

function indexMountTree(mounts: readonly MountEntry[]): MountTree | undefined {
  const byId = new Map<string, MountEntry>();

  for (const entry of mounts) {
    if (byId.has(entry.mountId)) {
      return;
    }

    byId.set(entry.mountId, entry);
  }

  const baseRoots: MountEntry[] = [];
  const childrenByParent = new Map<string, MountEntry[]>();

  for (const entry of mounts) {
    const isSelfParent = entry.parentId === entry.mountId;

    if (isSelfParent || !byId.has(entry.parentId)) {
      if (entry.mountPoint !== "/") {
        return;
      }

      baseRoots.push(entry);
      continue;
    }

    const siblings = childrenByParent.get(entry.parentId);

    if (siblings) {
      siblings.push(entry);
    } else {
      childrenByParent.set(entry.parentId, [entry]);
    }
  }

  const [baseRoot] = baseRoots;

  if (!baseRoot || baseRoots.length !== 1) {
    return;
  }

  const grounded = new Set<string>([baseRoot.mountId]);

  for (const entry of mounts) {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cursor: MountEntry | undefined = entry;

    while (cursor && !grounded.has(cursor.mountId)) {
      if (seen.has(cursor.mountId)) {
        return;
      }

      seen.add(cursor.mountId);
      chain.push(cursor.mountId);
      cursor = byId.get(cursor.parentId);
    }

    if (!cursor) {
      return;
    }

    for (const id of chain) {
      grounded.add(id);
    }
  }

  return { baseRoot, childrenByParent };
}

/** Return the visible mounts from a parsed `mountinfo` tree, resolving overmounts and hidden descendants. */
function collectVisibleMounts(
  mounts: readonly MountEntry[],
): MountEntry[] | undefined {
  const tree = indexMountTree(mounts);

  if (!tree) {
    return;
  }

  const visible: MountEntry[] = [];
  const visited = new Set<string>();
  const stack: MountEntry[] = [tree.baseRoot];

  while (stack.length > 0) {
    const next = stack.pop();

    if (!next) {
      break;
    }

    let current = next;

    while (true) {
      if (visited.has(current.mountId)) {
        return;
      }

      visited.add(current.mountId);

      const children = tree.childrenByParent.get(current.mountId) ?? [];
      const overmounts: MountEntry[] = [];
      const submounts: MountEntry[] = [];

      for (const child of children) {
        if (child.mountPoint === current.mountPoint) {
          overmounts.push(child);
        } else {
          submounts.push(child);
        }
      }

      if (overmounts.length > 1) {
        return;
      }

      const [overmount] = overmounts;

      if (overmount) {
        current = overmount;
        continue;
      }

      visible.push(current);

      const seenPoints = new Set<string>();

      for (const child of submounts) {
        if (
          !isInsideDirectory(child.mountPoint, current.mountPoint) ||
          seenPoints.has(child.mountPoint)
        ) {
          return;
        }

        seenPoints.add(child.mountPoint);
      }

      submounts.sort((left, right) => {
        const leftKey = `${left.mountPoint.replace(/\/+$/, "")}/`;
        const rightKey = `${right.mountPoint.replace(/\/+$/, "")}/`;

        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      });

      let lastKept: MountEntry | undefined;

      for (const child of submounts) {
        if (
          lastKept &&
          isInsideDirectory(child.mountPoint, lastKept.mountPoint)
        ) {
          continue;
        }

        lastKept = child;
        stack.push(child);
      }

      break;
    }
  }

  return visible;
}

function findCoveringMount(
  mounts: readonly MountEntry[],
  targetPath: string,
): MountEntry | undefined {
  let match: MountEntry | undefined;

  for (const entry of mounts) {
    if (
      isInsideDirectory(targetPath, entry.mountPoint) &&
      (!match || entry.mountPoint.length > match.mountPoint.length)
    ) {
      match = entry;
    }
  }

  return match;
}

/** Collect mount aliases whose backing filesystem overlaps `releaseRoot`, plus any `proc` or `fdescfs` mounts. */
function collectMountForbiddenRoots(
  mounts: readonly MountEntry[],
  releaseRoot?: string,
): string[] {
  const forbidden = new Set<string>(forbiddenSystemRoots);

  for (const entry of mounts) {
    if (entry.fsType === "proc" || entry.fsType === "fdescfs") {
      forbidden.add(entry.mountPoint);
    }
  }

  if (!releaseRoot) {
    return [...forbidden];
  }

  const backingSubtrees: {
    mount: MountEntry;
    visiblePath: string;
    dev: string;
    path: string;
  }[] = [];

  const cover = findCoveringMount(mounts, releaseRoot);

  if (cover?.mntRoot.startsWith("/")) {
    const rel = relative(cover.mountPoint, releaseRoot);

    backingSubtrees.push({
      mount: cover,
      visiblePath: releaseRoot,
      dev: cover.dev,
      path: rel ? join(cover.mntRoot, rel) : cover.mntRoot,
    });
  }

  for (const entry of mounts) {
    if (
      entry.mntRoot.startsWith("/") &&
      entry.mountPoint !== releaseRoot &&
      isInsideDirectory(entry.mountPoint, releaseRoot)
    ) {
      backingSubtrees.push({
        mount: entry,
        visiblePath: entry.mountPoint,
        dev: entry.dev,
        path: entry.mntRoot,
      });
    }
  }

  for (const entry of mounts) {
    if (!entry.mntRoot.startsWith("/")) {
      continue;
    }

    for (const backing of backingSubtrees) {
      if (entry.dev !== backing.dev) {
        continue;
      }

      if (isInsideDirectory(entry.mntRoot, backing.path)) {
        const rel = relative(backing.path, entry.mntRoot);

        const managedPath = rel
          ? join(backing.visiblePath, rel)
          : backing.visiblePath;

        if (findCoveringMount(mounts, managedPath) === backing.mount) {
          forbidden.add(entry.mountPoint);
        }
      } else if (isInsideDirectory(backing.path, entry.mntRoot)) {
        const rel = relative(entry.mntRoot, backing.path);
        const projected = rel ? join(entry.mountPoint, rel) : entry.mountPoint;

        if (findCoveringMount(mounts, projected) === entry) {
          forbidden.add(projected);
        }
      }
    }
  }

  return [...forbidden];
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
    lstat(join(releaseRoot, "previous")).catch(() => null),
    stat(join(releaseRoot, "previous")).catch(() => null),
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

    const info = await lstat(current).catch(() => null);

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

  if (hasDisallowedServiceDirectives(props)) {
    return;
  }

  const privateTmpProp = props["PrivateTmp"];

  if (privateTmpProp?.data !== false) {
    return;
  }

  const protectHomeProp = props["ProtectHome"];

  if (protectHomeProp?.data !== "no" && protectHomeProp?.data !== "read-only") {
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
  mounts: readonly MountEntry[],
  releaseRoot?: string,
): Promise<string | undefined> {
  if (!bunBinaryPattern.test(basename(executable))) {
    return;
  }

  const forbiddenRoots = new Set<string>(collectMountForbiddenRoots(mounts));
  let forbiddenIds: PathIdentity[] = [];

  if (releaseRoot) {
    const rawRoot = resolve(releaseRoot);

    const [realRoot, realReleases, realCurrent, realPrevious] =
      await Promise.all([
        realpath(rawRoot).catch(() => null),
        realpath(join(rawRoot, "releases")).catch(() => null),
        realpath(join(rawRoot, "current")).catch(() => null),
        realpath(join(rawRoot, "previous")).catch(() => null),
      ]);

    const managedRoots = new Set<string>([rawRoot]);

    for (const resolvedRoot of [
      realRoot,
      realReleases,
      realCurrent,
      realPrevious,
    ]) {
      if (resolvedRoot) {
        managedRoots.add(resolvedRoot);
      }
    }

    for (const managedRoot of managedRoots) {
      forbiddenRoots.add(managedRoot);

      for (const root of collectMountForbiddenRoots(mounts, managedRoot)) {
        forbiddenRoots.add(root);
      }
    }

    forbiddenIds = await collectForbiddenIdentities(rawRoot);
  }

  const resolved = await resolveOutsideReleaseRoot(
    executable,
    [...forbiddenRoots],
    forbiddenIds,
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

async function verifySameMountContext(
  input: CandidateBunInput,
): Promise<MountEntry[]> {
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

  const selfMounts =
    selfMountinfo !== null ? parseMountInfo(selfMountinfo) : undefined;

  const managerMounts =
    managerMountinfo !== null ? parseMountInfo(managerMountinfo) : undefined;

  if (!selfMounts || !managerMounts) {
    throw new StepError("migration-required");
  }

  const selfVisibleMounts = collectVisibleMounts(selfMounts);
  const managerVisibleMounts = collectVisibleMounts(managerMounts);
  const selfRootMountIds = rootMountIdsOf(selfMounts);
  const managerRootMountIds = rootMountIdsOf(managerMounts);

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
    !sameRootMounts ||
    !selfVisibleMounts ||
    !managerVisibleMounts
  ) {
    throw new StepError("migration-required");
  }

  return selfVisibleMounts;
}

async function checkGatewayUnitBun(
  input: CandidateBunInput,
  required: string,
): Promise<void> {
  if (!input.gatewayUnit) {
    return;
  }

  const mounts = await verifySameMountContext(input);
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
    mounts,
    input.releaseRoot,
  );

  if (!resolved) {
    throw new StepError("migration-required");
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
