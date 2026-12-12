import { dlopen } from "bun:ffi";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { firstLine } from "./officer-socket";

/** How long a timed-out operator command has to stop before SIGKILL. */
const stopMilliseconds = 5000;

/**
 * The UID of the process connected to the accepted socket on standard input,
 * from Linux `SO_PEERCRED`, or `undefined` when the kernel does not say.
 */
export function peerUid() {
  const libc = dlopen("libc.so.6", {
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
  });

  try {
    // SOL_SOCKET (1), SO_PEERCRED (17): pid, uid and gid of the connected peer.
    const peer = new Uint32Array(3);
    const length = new Uint32Array([peer.byteLength]);

    return libc.symbols.getsockopt(0, 1, 17, peer, length) === 0 &&
      length[0] === peer.byteLength
      ? peer[1]
      : undefined;
  } finally {
    libc.close();
  }
}

/** The first request line on the accepted socket, read within `milliseconds`. */
export async function readAcceptedLine(maximum: number, milliseconds: number) {
  const read = new AbortController();
  const stdin = process.stdin.iterator({ destroyOnReturn: false });

  try {
    return await Promise.race([
      firstLine(stdin, maximum),
      sleep(milliseconds, undefined, { signal: read.signal }),
    ]);
  } finally {
    read.abort();
  }
}

/** Write one JSON line back on the accepted socket. */
export async function writeAcceptedLine(value: unknown, maximum: number) {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);

  if (bytes.length > maximum) {
    throw new Error("Socket response is too large.");
  }

  const socket = createWriteStream("/dev/null", { fd: 0, autoClose: false });

  await new Promise<void>((resolve, reject) => {
    socket.write(bytes, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (pid === undefined) {
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    // The process group has already exited.
  }
}

/**
 * Run an operator-owned command with `args` appended, in its own process
 * group, with only `PATH` and `LANG` set, and return its standard output. It
 * fails, without saying why, when the command fails, writes more than
 * `maximum` bytes or runs past `milliseconds`. A command that writes too much
 * or runs too long gets SIGTERM, and SIGKILL 5 seconds later, sent to its
 * whole group so that anything it started stops too.
 */
export function runOperatorCommand(
  command: readonly string[],
  args: readonly string[],
  options: { milliseconds: number; maximum: number },
) {
  const [executable, ...fixed] = command;

  if (!executable) {
    return Promise.reject(new Error("The operator command is missing."));
  }

  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, [...fixed, ...args], {
      detached: true,
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      stdio: ["ignore", "pipe", "ignore"],
    });

    const output: Buffer[] = [];
    let size = 0;
    let failed = false;
    let kill: ReturnType<typeof setTimeout> | undefined;

    const stop = () => {
      failed = true;
      signalGroup(child.pid, "SIGTERM");
      kill ??= setTimeout(() => {
        signalGroup(child.pid, "SIGKILL");
        // Stop waiting for output from anything that left the group.
        child.stdout.destroy();
      }, stopMilliseconds);
    };

    const deadline = setTimeout(stop, options.milliseconds);

    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;

      if (size > options.maximum) {
        stop();
      } else {
        output.push(chunk);
      }
    });

    child.on("error", () => {
      failed = true;
    });

    child.on("close", (code) => {
      // Leave any SIGKILL timer running: it stops what is left in the group.
      clearTimeout(deadline);

      if (failed || code !== 0) {
        reject(new Error("The operator command failed."));
      } else {
        resolve(Buffer.concat(output).toString("utf8"));
      }
    });
  });
}

/**
 * Answer one officer on a systemd socket accepted on standard input. Prove
 * the caller's UID, read its request line and write back what `handle`
 * returns for that UID; `undefined` answers nothing. Anything that throws
 * answers `failure`, so a failure never says why.
 */
export async function serveAcceptedRequest(options: {
  requestBytes: number;
  replyBytes: number;
  failure: unknown;
  handle(uid: number, line: string | undefined): Promise<unknown>;
}) {
  if (process.platform !== "linux") {
    throw new Error("Systemd officer sockets need Linux.");
  }

  try {
    const uid = peerUid();

    if (uid === undefined) {
      return;
    }

    const reply = await options.handle(
      uid,
      await readAcceptedLine(options.requestBytes, 5000),
    );

    if (reply !== undefined) {
      await writeAcceptedLine(reply, options.replyBytes);
    }
  } catch {
    await writeAcceptedLine(options.failure, options.replyBytes).catch(
      () => {},
    );
  } finally {
    process.stdin.destroy();
  }
}
