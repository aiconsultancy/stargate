import { lstat, open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { Result, Schema } from "effect";
import { type CommandRunner, StepError } from "../exec";

export type CandidateBunInput = {
  runner: CommandRunner;
  signal: AbortSignal;
  gatewayUnit?: string;
  bunVersion?: string;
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

function isPrivateTmpPath(path: string): boolean {
  return path.startsWith("/tmp/") || path.startsWith("/var/tmp/");
}

function isProtectedHomePath(path: string): boolean {
  return (
    path.startsWith("/home/") ||
    path.startsWith("/root/") ||
    path.startsWith("/run/user/")
  );
}

type GatewayServiceInspection = {
  executable: string;
  privateTmp: boolean;
  protectHomeMasked: boolean;
};

/** Extract the single absolute executable and mount safety flags from `org.freedesktop.systemd1.Service`. */
function parseGatewayService(
  stdout: string,
): GatewayServiceInspection | undefined {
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

  if (
    privateTmpProp !== undefined &&
    typeof privateTmpProp.data !== "boolean"
  ) {
    return;
  }

  const protectHomeProp = props["ProtectHome"];

  if (
    protectHomeProp !== undefined &&
    typeof protectHomeProp.data !== "string"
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

  return {
    executable,
    privateTmp: privateTmpProp?.data === true,
    protectHomeMasked:
      protectHomeProp?.data === "yes" || protectHomeProp?.data === "tmpfs",
  };
}

async function resolveVerifiedBunBinary(
  executable: string,
): Promise<string | undefined> {
  if (!bunBinaryPattern.test(basename(executable))) {
    return;
  }

  const resolved = await realpath(executable).catch(() => null);

  if (!resolved || !bunBinaryPattern.test(basename(resolved))) {
    return;
  }

  const info = await lstat(resolved).catch(() => null);

  if (!info?.isFile() || (info.mode & 0o111) === 0) {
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

async function checkGatewayUnitBun(
  input: CandidateBunInput,
  required: string,
): Promise<void> {
  if (!input.gatewayUnit) {
    return;
  }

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

  const inspection =
    shown.code === 0 ? parseGatewayService(shown.stdout) : undefined;

  if (!inspection) {
    throw new StepError("migration-required");
  }

  const resolved = await resolveVerifiedBunBinary(inspection.executable);

  if (
    !resolved ||
    (inspection.privateTmp &&
      (isPrivateTmpPath(inspection.executable) ||
        isPrivateTmpPath(resolved))) ||
    (inspection.protectHomeMasked &&
      (isProtectedHomePath(inspection.executable) ||
        isProtectedHomePath(resolved)))
  ) {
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
