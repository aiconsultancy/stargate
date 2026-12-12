import { createConnection } from "node:net";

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

/** Handle `items` as they arrive, with at most `limit` running at once. */
export async function runBounded<T>(
  items: AsyncIterable<T>,
  limit: number,
  handle: (item: T) => Promise<void>,
) {
  const running = new Set<Promise<void>>();

  for await (const item of items) {
    const task = handle(item);

    running.add(task);
    task.then(
      () => {
        running.delete(task);
      },
      () => {
        running.delete(task);
      },
    );

    if (running.size >= limit) {
      await Promise.race(running);
    }
  }

  await Promise.all(running);
}

/**
 * Send one JSON line to an officer's private socket and return the first line
 * of the answer. A timeout or a connection error rejects.
 */
export async function relayLine(
  socket: string,
  payload: unknown,
  options: { milliseconds: number; maximum: number },
) {
  const connection = createConnection(socket);

  connection.setTimeout(options.milliseconds, () => {
    connection.destroy(new Error("The officer socket timed out."));
  });

  try {
    connection.write(`${JSON.stringify(payload)}\n`);

    return await firstLine(connection, options.maximum);
  } finally {
    connection.destroy();
  }
}
