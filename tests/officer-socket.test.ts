import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayLine, runBounded } from "../scripts/officer-socket";
import { runOperatorCommand } from "../scripts/officer-socket-host";
import { closeServer } from "./socket-activation-fixture";

const limits = { milliseconds: 10_000, maximum: 4096 };

function alive(pid: number) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

test.concurrent("bounded handling runs every item with no more than the limit at once", async () => {
  let running = 0;
  let most = 0;
  const handled: number[] = [];

  async function* items() {
    for (let item = 0; item < 6; item += 1) {
      yield item;
    }
  }

  await runBounded(items(), 2, async (item) => {
    running += 1;
    most = Math.max(most, running);
    await Bun.sleep(20);
    handled.push(item);
    running -= 1;
  });

  expect(most).toBe(2);
  expect(handled.toSorted()).toEqual([0, 1, 2, 3, 4, 5]);
});

async function listen(server: Server, path: string) {
  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });
}

test.concurrent("a relay returns the first line of the answer", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-socket-")));
  const socket = join(root, "answering.sock");

  const server = createServer((client) => {
    client.once("data", () => {
      client.end(`one\ntwo\n${"x".repeat(200)}\n`);
    });
  });

  await listen(server, socket);

  try {
    expect(await relayLine(socket, { ask: 1 }, limits)).toBe("one\n");
  } finally {
    await closeServer(server);
    rmSync(root, { force: true, recursive: true });
  }
}, 30_000);

test.concurrent("a relay rejects a missing socket and gives up on a silent one", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-socket-")));
  const socket = join(root, "silent.sock");
  const connections = new Set<Socket>();

  // Read and drop each request, and never answer.
  const server = createServer((client) => {
    connections.add(client);
    client.resume();
  });

  await listen(server, socket);

  try {
    expect(
      await relayLine(join(root, "missing.sock"), {}, limits).catch(
        () => "rejected",
      ),
    ).toBe("rejected");

    const started = Date.now();

    expect(
      await relayLine(socket, {}, { milliseconds: 200, maximum: 4096 }).catch(
        () => "rejected",
      ),
    ).toBe("rejected");
    expect(Date.now() - started).toBeLessThan(10_000);
  } finally {
    for (const connection of connections) {
      connection.destroy();
    }

    await closeServer(server);
    rmSync(root, { force: true, recursive: true });
  }
}, 30_000);

test.concurrent("an operator command gets its arguments, a fixed environment and no say in why it failed", async () => {
  expect(
    await runOperatorCommand(
      ["/bin/sh", "-c", 'printf "%s %s|%s|%s" "$0" "$1" "$PATH" "$HOME"'],
      ["first", "second"],
      limits,
    ),
  ).toBe("first second|/usr/bin:/bin|");

  for (const [command, maximum] of [
    [["/bin/sh", "-c", "echo partial; exit 3"], 4096],
    [["/bin/sh", "-c", "head -c 100000 /dev/zero"], 1000],
    [["/nonexistent/operator-command"], 4096],
    [[], 4096],
  ] as const) {
    expect(
      await runOperatorCommand(command, [], {
        milliseconds: 10_000,
        maximum,
      }).catch((error: unknown) => (error as Error).message),
    ).toMatch(/^The operator command (failed|is missing)\.$/u);
  }
}, 60_000);

test.concurrent("a timed-out operator command is stopped with everything it started", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-command-")));
  const pidFile = join(root, "child.pid");

  try {
    const started = Date.now();

    expect(
      await runOperatorCommand(
        ["/bin/sh", "-c", 'sleep 60 & echo $! > "$0"; wait'],
        [pidFile],
        { milliseconds: 500, maximum: 4096 },
      ).catch(() => "rejected"),
    ).toBe("rejected");
    expect(Date.now() - started).toBeLessThan(5000);

    const child = Number(readFileSync(pidFile, "utf8"));

    for (let tries = 0; tries < 50 && alive(child); tries += 1) {
      await Bun.sleep(100);
    }

    expect(alive(child)).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 60_000);

test.concurrent("a child that ignores SIGTERM is killed after its stopped command has exited", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-command-")));
  const pidFile = join(root, "child.pid");

  try {
    expect(
      await runOperatorCommand(
        [
          "/bin/sh",
          "-c",
          `(trap '' TERM; exec sleep 60) > /dev/null & echo $! > "$0"; sleep 60`,
        ],
        [pidFile],
        { milliseconds: 500, maximum: 4096 },
      ).catch(() => "rejected"),
    ).toBe("rejected");

    const child = Number(readFileSync(pidFile, "utf8"));

    for (let tries = 0; tries < 150 && alive(child); tries += 1) {
      await Bun.sleep(100);
    }

    expect(alive(child)).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 60_000);

test.concurrent("an operator command that ignores SIGTERM is killed five seconds later", async () => {
  const started = Date.now();

  expect(
    await runOperatorCommand(["/bin/sh", "-c", "trap '' TERM; sleep 60"], [], {
      milliseconds: 500,
      maximum: 4096,
    }).catch(() => "rejected"),
  ).toBe("rejected");

  const elapsed = Date.now() - started;

  expect(elapsed).toBeGreaterThanOrEqual(5000);
  expect(elapsed).toBeLessThan(30_000);
}, 60_000);
