import { dlopen } from "bun:ffi";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { peerUid, readAcceptedLine, writeAcceptedLine } from "./officer-socket";

const policyResult = Schema.fromJsonString(
  Schema.Struct({
    checkout: Schema.String,
    checkoutUid: Schema.Int,
    callerUid: Schema.Int,
    origin: Schema.String,
    expectedOrigin: Schema.String,
    gitOptions: Schema.Array(Schema.String),
    gitEnvironment: Schema.Record(Schema.String, Schema.String),
    gitRunner: Schema.Array(Schema.String),
  }),
);

const envelope = Schema.fromJsonString(
  Schema.Struct({ tool: Schema.String, args: Schema.Unknown }),
);

type SocketDependencies = {
  operation(
    tool: unknown,
    args: unknown,
  ): { tool: string; args: { repository: string } };
  execute(input: string): Promise<unknown>;
};

function readPolicy(
  command: string[],
  tool: string,
  repository: string,
  peerUid: number,
) {
  const [executable, ...args] = command;

  if (!executable) {
    throw new Error("Repository policy command is missing.");
  }

  return new Promise<string>((resolve, reject) => {
    execFile(
      executable,
      [...args, tool, repository, String(peerUid)],
      {
        timeout: 25_000,
        maxBuffer: 32_768,
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      },
      (error, stdout) => {
        if (error) {
          reject(new Error("Repository policy is unavailable."));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

export async function serveRepositorySocket(
  command: string[],
  dependencies: SocketDependencies,
) {
  if (process.platform !== "linux") {
    throw new Error("Systemd repository sockets need Linux.");
  }

  const libc = dlopen("libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  });

  try {
    // The officer connected to this accepted socket.
    const uid = peerUid();

    if (uid === undefined) {
      return;
    }

    const line = await readAcceptedLine(4096, 5000);
    const { tool, args } = Schema.decodeUnknownSync(envelope)(line);
    const request = dependencies.operation(tool, args);

    const policy = Schema.decodeUnknownSync(policyResult)(
      await readPolicy(command, tool, request.args.repository, uid),
    );

    if (policy.callerUid !== uid) {
      return;
    }

    const git = join(policy.checkout, ".git");

    for (const folder of [policy.checkout, git]) {
      const info = await stat(folder);

      if (
        !info.isDirectory() ||
        info.uid !== policy.checkoutUid ||
        (info.mode & 0o022) !== 0 ||
        (await realpath(folder)) !== folder
      ) {
        throw new Error("Protected checkout ownership differs.");
      }
    }

    const directory = await open(
      git,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );

    try {
      // LOCK_EX | LOCK_NB on the existing directory inode. Keep the descriptor
      // Live across Git execution without creating a lockfile in the checkout.
      if (
        tool === "refresh_origin" &&
        libc.symbols.flock(directory.fd, 6) !== 0
      ) {
        throw new Error("Repository refresh is already running.");
      }

      const result = await dependencies.execute(
        JSON.stringify({ ...policy, request }),
      );

      await writeAcceptedLine(result, 32_768);
    } finally {
      await directory.close();
    }
  } catch {
    await writeAcceptedLine(
      {
        error:
          "Repository operation failed. Check the repository, branch and path or report it to the operator.",
      },
      32_768,
    ).catch(() => {});
  } finally {
    libc.close();
    process.stdin.destroy();
  }
}
