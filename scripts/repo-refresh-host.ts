import { dlopen } from "bun:ffi";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import {
  runOperatorCommand,
  serveAcceptedRequest,
} from "./officer-socket-host";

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

/** Take an exclusive, non-blocking `flock` on an open descriptor. */
function lockExclusive(fd: number) {
  const libc = dlopen("libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  });

  try {
    // LOCK_EX | LOCK_NB.
    return libc.symbols.flock(fd, 6) === 0;
  } finally {
    libc.close();
  }
}

export async function serveRepositorySocket(
  command: string[],
  dependencies: SocketDependencies,
) {
  await serveAcceptedRequest({
    requestBytes: 4096,
    replyBytes: 32_768,
    failure: {
      error:
        "Repository operation failed. Check the repository, branch and path or report it to the operator.",
    },
    async handle(uid, line) {
      const { tool, args } = Schema.decodeUnknownSync(envelope)(line);
      const request = dependencies.operation(tool, args);

      const policy = Schema.decodeUnknownSync(policyResult)(
        await runOperatorCommand(
          command,
          [tool, request.args.repository, String(uid)],
          { milliseconds: 25_000, maximum: 32_768 },
        ),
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
        // Lock the existing directory inode, with no lockfile in the checkout.
        // The descriptor stays open, and the lock held, while Git runs.
        if (tool === "refresh_origin" && !lockExclusive(directory.fd)) {
          throw new Error("Repository refresh is already running.");
        }

        return await dependencies.execute(
          JSON.stringify({ ...policy, request }),
        );
      } finally {
        await directory.close();
      }
    },
  });
}
