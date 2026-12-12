import { dlopen } from "bun:ffi";
import { createWriteStream } from "node:fs";
import { setTimeout } from "node:timers/promises";

/** Newline-terminated lines of a byte stream, stopping at one over `maximum` bytes. */
export async function* lines(stream: AsyncIterable<unknown>, maximum: number) {
  let pending = Buffer.alloc(0);

  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error("Use a byte stream.");
    }

    let start = 0;

    while (start < chunk.length) {
      const end = chunk.indexOf(10, start) + 1;
      const piece = chunk.subarray(start, end === 0 ? chunk.length : end);

      if (pending.length + piece.length > maximum) {
        return;
      }

      pending = Buffer.concat([pending, piece]);

      if (end === 0) {
        break;
      }

      yield pending.toString("utf8");
      pending = Buffer.alloc(0);
      start = end;
    }
  }
}

/** The first newline-terminated line of a byte stream, if it fits in `maximum` bytes. */
export async function firstLine(
  stream: AsyncIterable<unknown>,
  maximum: number,
) {
  const input = lines(stream, maximum);

  try {
    const line = await input.next();

    return line.done ? undefined : line.value;
  } finally {
    await input.return(undefined);
  }
}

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
      setTimeout(milliseconds, undefined, { signal: read.signal }),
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
