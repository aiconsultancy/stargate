import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRequest, replyText } from "../scripts/officer-repos";

const repositories = [
  {
    repository: "example/default",
    checkedOut: true,
    static: true,
    pending: null,
  },
  {
    repository: "example/widgets",
    checkedOut: false,
    static: false,
    pending: "checkout",
  },
  {
    repository: "example/gadgets",
    checkedOut: true,
    static: false,
    pending: "remove",
  },
  {
    repository: "example/archive",
    checkedOut: false,
    static: false,
    pending: null,
  },
] as const;

async function closeServer(server: Server) {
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

/** Run the MCP server with these JSON-RPC lines and return its replies. */
async function mcp(socket: string, messages: unknown[]) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      "scripts/officer-repos.ts",
      "mcp",
      "--socket",
      socket,
    ],
    {
      stdin: new Blob(
        messages.map((message) => `${JSON.stringify(message)}\n`),
      ),
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  const [output, status] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);

  expect(status).toBe(0);

  return output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

const call = (id: number, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "repos", arguments: args },
});

test("only the four operations reach the service, with owner/name repositories in lower case", () => {
  expect(readRequest({ operation: "available" })).toEqual({
    operation: "available",
  });
  expect(readRequest({ operation: "status" })).toEqual({ operation: "status" });
  expect(
    readRequest({ operation: "checkout", repository: "Example/Widgets" }),
  ).toEqual({
    operation: "checkout",
    repository: "example/widgets",
  });
  expect(
    readRequest({ operation: "remove", repository: "example/a.b_c-d" }),
  ).toEqual({
    operation: "remove",
    repository: "example/a.b_c-d",
  });

  for (const refused of [
    undefined,
    { operation: "checkout" },
    { operation: "available", repository: "example/widgets" },
    { operation: "checkout", repository: "example/widgets", path: "/srv" },
    { operation: "checkout", repository: "example/.." },
    { operation: "checkout", repository: "example/." },
    { operation: "checkout", repository: "../widgets" },
    { operation: "checkout", repository: "example/widgets/extra" },
    { operation: "checkout", repository: "-example/widgets" },
    { operation: "checkout", repository: "https://github.com/example/widgets" },
    { operation: "clone", repository: "example/widgets" },
  ]) {
    expect(readRequest(refused)).toBeUndefined();
  }
});

test("a checkout or removal tells the officer to stand its crew down for the reload", () => {
  const checkout = {
    operation: "checkout",
    repository: "example/widgets",
  } as const;

  const remove = {
    operation: "remove",
    repository: "example/widgets",
  } as const;

  const reload = { ok: true, repositories: [], reload: true } as const;
  const unchanged = { ok: true, repositories: [], reload: false } as const;

  expect(replyText(checkout, reload)).toBe(
    "Checked out example/widgets. Tell your crew to stand down now, then end your turn: Stargate reloads your engine once all of you have stopped.",
  );
  expect(replyText(remove, reload)).toBe(
    "Stargate removes example/widgets when your engine reloads. Tell your crew to stand down now, then end your turn: Stargate reloads your engine once all of you have stopped.",
  );
  expect(replyText(checkout, unchanged)).toBe(
    "Nothing to change: example/widgets is already checked out.",
  );
  expect(replyText(remove, unchanged)).toBe(
    "Nothing to change: example/widgets is not checked out.",
  );
  expect(
    replyText(remove, {
      ok: false,
      error: "The operator installed example/default.",
    }),
  ).toBe("The operator installed example/default.");
});

test("lists name each repository's checkout state and whether the operator installed it", () => {
  const reply = { ok: true, repositories, reload: false } as const;

  expect(replyText({ operation: "available" }, reply)).toBe(
    [
      "Repositories your fleet works on:",
      "- example/default (checked out; installed by the operator, cannot be removed)",
      "- example/widgets (checked out, loads when your engine reloads)",
      "- example/gadgets (removed when your engine reloads)",
      "- example/archive",
    ].join("\n"),
  );
  expect(
    replyText({ operation: "status" }, { ...reply, repositories: [] }),
  ).toBe("You have no repository checkouts.");
  expect(
    replyText({ operation: "available" }, { ...reply, repositories: [] }),
  ).toBe(
    "Your fleet's initiatives list no repositories, and none of their projects link one.",
  );
});

test("the MCP server relays valid calls to its socket and refuses the rest locally", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-repos-")));
  const socket = join(root, "repos.sock");
  const requests: unknown[] = [];

  const answers = [
    `${JSON.stringify({ ok: true, repositories: [], reload: true })}\n`,
    `${JSON.stringify({ ok: true, repositories, reload: false, extra: 1 })}\n`,
  ];

  const server = createServer((client) => {
    client.once("data", (input) => {
      requests.push(JSON.parse(input.toString("utf8")));
      client.end(answers.shift() ?? "");
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(socket, resolve);
  });

  try {
    const [initialised, listed, checkedOut, refused, malformed, unknown] =
      await mcp(socket, [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18" },
        },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        call(3, { operation: "checkout", repository: "Example/Widgets" }),
        call(4, { operation: "checkout", repository: "example/.." }),
        call(5, { operation: "available" }),
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "clone" },
        },
      ]);

    expect(initialised).toMatchObject({
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "stargate" },
      },
    });
    expect(listed).toMatchObject({
      id: 2,
      result: {
        tools: [{ name: "repos", inputSchema: { required: ["operation"] } }],
      },
    });
    expect(checkedOut).toMatchObject({
      id: 3,
      result: {
        isError: false,
        content: [
          { type: "text", text: expect.stringContaining("stand down") },
        ],
      },
    });
    expect(refused).toMatchObject({ id: 4, result: { isError: true } });
    expect(malformed).toMatchObject({
      id: 5,
      result: {
        isError: true,
        content: [{ text: expect.stringContaining("repository service") }],
      },
    });
    expect(unknown).toMatchObject({ id: 6, error: { code: -32_601 } });
    expect(requests).toEqual([
      { operation: "checkout", repository: "example/widgets" },
      { operation: "available" },
    ]);
  } finally {
    await closeServer(server);
    rmSync(root, { force: true, recursive: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "socket activation passes the proven peer UID to the action and relays only its answer for that caller",
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "officer-repos-host-")),
    );

    const socket = join(root, "repos.sock");
    const action = join(root, "action.ts");
    const uid = process.getuid?.() ?? -1;
    const workers = new Set<Promise<number>>();

    const server = createServer({ pauseOnConnect: true }, (peer) => {
      const internal: unknown = Reflect.get(peer, "_handle");
      const fd = (internal as { fd?: number } | null)?.fd;

      if (fd === undefined) {
        peer.destroy();

        return;
      }

      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--no-install",
          "scripts/officer-repos.ts",
          "serve",
          "--",
          process.execPath,
          action,
        ],
        { stdin: fd, stdout: "ignore", stderr: "ignore" },
      );

      workers.add(
        child.exited.finally(() => {
          peer.destroy();
        }),
      );
    });

    await new Promise<void>((resolve) => {
      server.listen(socket, resolve);
    });

    async function ask(request: unknown, callerUid: number, output?: string) {
      const reply =
        output ??
        JSON.stringify({ ok: true, repositories: [], reload: true, callerUid });

      writeFileSync(
        action,
        `const [operation, repository, caller] = process.argv.slice(2);
        if (operation !== "checkout" || repository !== "example/widgets" || caller !== "${uid}") process.exit(99);
        console.log(${JSON.stringify(reply)});\n`,
      );
      const client = createConnection(socket);
      const answer: Buffer[] = [];

      client.write(`${JSON.stringify(request)}\n`);

      for await (const chunk of client) {
        if (Buffer.isBuffer(chunk)) {
          answer.push(chunk);
        }
      }

      return Buffer.concat(answer).toString("utf8");
    }

    const checkout = { operation: "checkout", repository: "Example/Widgets" };

    const unavailable = {
      ok: false,
      error:
        "Could not reach the fleet's repository service. Report it to the operator.",
    };

    try {
      expect(JSON.parse(await ask(checkout, uid))).toEqual({
        ok: true,
        repositories: [],
        reload: true,
      });
      expect(await ask(checkout, uid + 1)).toBe("");
      expect(JSON.parse(await ask({ ...checkout, path: "/srv" }, uid))).toEqual(
        unavailable,
      );
      expect(JSON.parse(await ask(checkout, uid, "not json"))).toEqual(
        unavailable,
      );
      expect(await Promise.all(workers)).toEqual([0, 0, 0, 0]);
    } finally {
      await closeServer(server);
      rmSync(root, { force: true, recursive: true });
    }
  },
  15_000,
);
