import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRequest, replyText } from "../scripts/officer-repos";
import {
  askSocket,
  closeServer,
  socketActivation,
} from "./socket-activation-fixture";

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

/** Run the MCP server with these JSON-RPC lines and return its replies, in the order it sent them. */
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

  // A valid answer for the checkout, and one with an unexpected key for the list.
  const answers: Record<string, unknown> = {
    checkout: { ok: true, repositories: [], reload: true },
    available: { ok: true, repositories, reload: false, extra: 1 },
  };

  const server = createServer((client) => {
    client.once("data", (input) => {
      const request = JSON.parse(input.toString("utf8")) as {
        operation: string;
      };

      requests.push(request);
      client.end(`${JSON.stringify(answers[request.operation])}\n`);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(socket, resolve);
  });

  try {
    const replies = await mcp(socket, [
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

    // Calls run side by side, so replies can arrive in any order.
    const [initialised, listed, checkedOut, refused, malformed, unknown] = [
      1, 2, 3, 4, 5, 6,
    ].map((id) =>
      replies.find((reply) => (reply as { id?: unknown }).id === id),
    );

    expect(replies).toHaveLength(6);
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
    expect(requests).toHaveLength(2);
    expect(requests).toEqual(
      expect.arrayContaining([
        { operation: "checkout", repository: "example/widgets" },
        { operation: "available" },
      ]),
    );
  } finally {
    await closeServer(server);
    rmSync(root, { force: true, recursive: true });
  }
});

test("a slow call holds up neither a ping nor another call", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-repos-")));
  const socket = join(root, "repos.sock");

  const server = createServer((client) => {
    client.once("data", (input) => {
      const request: unknown = JSON.parse(input.toString("utf8"));
      const reply = { ok: true, repositories: [], reload: true };

      if (
        typeof request === "object" &&
        request !== null &&
        "operation" in request &&
        request.operation === "checkout"
      ) {
        setTimeout(() => client.end(`${JSON.stringify(reply)}\n`), 1500);
      } else {
        client.end(`${JSON.stringify({ ...reply, reload: false })}\n`);
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(socket, resolve);
  });

  try {
    const replies = await mcp(socket, [
      call(1, { operation: "checkout", repository: "example/widgets" }),
      { jsonrpc: "2.0", id: 2, method: "ping" },
      call(3, { operation: "status" }),
    ]);

    expect(replies).toMatchObject([{ id: 2 }, { id: 3 }, { id: 1 }]);
  } finally {
    await closeServer(server);
    rmSync(root, { force: true, recursive: true });
  }
}, 30_000);

test("a missing repository service is reported to the officer as unavailable", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-repos-")));

  try {
    const [reply] = await mcp(join(root, "missing.sock"), [
      call(1, { operation: "status" }),
    ]);

    expect(reply).toMatchObject({
      id: 1,
      result: {
        isError: true,
        content: [{ text: expect.stringContaining("repository service") }],
      },
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 30_000);

test.skipIf(process.platform !== "linux")(
  "socket activation passes the proven peer UID to the action and relays only its answer for that caller",
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "officer-repos-host-")),
    );

    const socket = join(root, "repos.sock");
    const action = join(root, "action.ts");
    const uid = process.getuid?.() ?? -1;

    const activation = await socketActivation(socket, [
      "scripts/officer-repos.ts",
      "serve",
      "--",
      process.execPath,
      action,
    ]);

    /** Send `request` to the broker, whose action checks its arguments and prints `output`. */
    async function ask(request: unknown, output: string, status = 0) {
      writeFileSync(
        action,
        `const [operation, repository, caller] = process.argv.slice(2);
        const expected = { checkout: "example/widgets", available: "-" }[operation];
        if (repository !== expected || caller !== "${uid}") process.exit(99);
        console.log(${JSON.stringify(output)});
        process.exit(${status});\n`,
      );

      return askSocket(
        socket,
        `${typeof request === "string" ? request : JSON.stringify(request)}\n`,
      );
    }

    const answer = (callerUid: number) =>
      JSON.stringify({ ok: true, repositories: [], reload: true, callerUid });

    const checkout = { operation: "checkout", repository: "Example/Widgets" };

    const unavailable = {
      ok: false,
      error:
        "Could not reach the fleet's repository service. Report it to the operator.",
    };

    try {
      expect(JSON.parse(await ask(checkout, answer(uid)))).toEqual({
        ok: true,
        repositories: [],
        reload: true,
      });
      expect(
        JSON.parse(await ask({ operation: "available" }, answer(uid))),
      ).toEqual({ ok: true, repositories: [], reload: true });
      expect(await ask(checkout, answer(uid + 1))).toBe("");

      for (const [request, output, status] of [
        [{ ...checkout, path: "/srv" }, answer(uid), 0],
        [
          `{"operation":"checkout",${" ".repeat(5000)}"repository":"example/widgets"}`,
          answer(uid),
          0,
        ],
        [checkout, "not json", 0],
        [checkout, answer(uid), 3],
      ] as const) {
        expect(JSON.parse(await ask(request, output, status))).toEqual(
          unavailable,
        );
      }

      expect(await activation.exited()).toEqual([0, 0, 0, 0, 0, 0, 0]);
    } finally {
      await activation.close();
      rmSync(root, { force: true, recursive: true });
    }
  },
  60_000,
);
