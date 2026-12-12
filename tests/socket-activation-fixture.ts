import { createConnection, createServer, type Server } from "node:net";

export async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(new Error("Could not close fixture.", { cause: error }));
      } else {
        resolve();
      }
    });
  });
}

/**
 * Listen on `socket` and, as systemd's `Accept=yes` does, start a Bun process
 * running `args` for each connection with the accepted socket on standard
 * input. `exited` gives each process's exit status, in order of connection.
 */
export async function socketActivation(socket: string, args: string[]) {
  const workers: Promise<number>[] = [];

  const server = createServer({ pauseOnConnect: true }, (peer) => {
    const internal: unknown = Reflect.get(peer, "_handle");
    const fd = (internal as { fd?: number } | null)?.fd;

    if (fd === undefined) {
      peer.destroy();

      return;
    }

    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "--no-install", ...args],
      { stdin: fd, stdout: "ignore", stderr: "ignore" },
    );

    workers.push(
      child.exited.finally(() => {
        peer.destroy();
      }),
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(socket, resolve);
  });

  return {
    exited: () => Promise.all(workers),
    close: () => closeServer(server),
  };
}

/** Send `line` to the Unix socket and return all it answers before closing. */
export async function askSocket(socket: string, line: string) {
  const client = createConnection(socket);
  const answer: Buffer[] = [];

  client.write(line);

  for await (const chunk of client) {
    if (Buffer.isBuffer(chunk)) {
      answer.push(chunk);
    }
  }

  return Buffer.concat(answer).toString("utf8");
}
