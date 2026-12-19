import { join } from "node:path";
import { fileURLToPath } from "node:url";
import packageManifest from "../../package.json";

export { packageManifest };

// Gateway/CLI paths only: import.meta must stay outside the crew plugin closure.
export const installationDirectory = fileURLToPath(
  new URL("../..", import.meta.url),
);

export const packageJsonPath = join(installationDirectory, "package.json");
export const templatesDirectory = join(installationDirectory, "templates");
export const assetsDirectory = join(installationDirectory, "assets");
export const mainEntrypoint = join(installationDirectory, "src", "main.ts");

/** Thrown when the running Bun interpreter is older than `engines.bun`. */
export class UnsupportedBunError extends Error {
  public constructor(version: string, required: string) {
    super(
      `Stargate requires Bun ${required} (running ${version}). Upgrade Bun and repoint installed systemd units; see docs/maintenance.md#upgrading-bun.`,
    );
  }
}

/** Fail closed when the running Bun version does not satisfy `engines.bun`. */
export function assertSupportedBun(
  version = Bun.version,
  required = packageManifest.engines.bun,
) {
  if (!Bun.semver.satisfies(version, required)) {
    throw new UnsupportedBunError(version, required);
  }
}
