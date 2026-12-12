import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const stdio = resolve("scripts/officer-stdio.ts");

test("officer tools answer the MCP protocol, run calls side by side and hide a failed call's error", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "officer-stdio-")));
  const server = join(root, "server.ts");

  writeFileSync(
    server,
    `import { serveOfficerTools } from ${JSON.stringify(stdio)};
    const tool = (name) => ({ name, description: name, inputSchema: { type: "object" } });
    await serveOfficerTools("fixture", [tool("slow"), tool("broken")], async (name, args) => {
      if (name === "broken") throw new Error("private detail");
      await Bun.sleep(1500);
      return { isError: false, text: JSON.stringify(args) };
    });\n`,
  );

  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "slow", arguments: { value: 1 } },
    },
    { jsonrpc: "2.0", id: 4, method: "ping" },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "broken" },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    "not json",
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "other" },
    },
  ];

  try {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "--no-install", server],
      {
        stdin: new Blob(
          requests.map((request) =>
            typeof request === "string"
              ? `${request}\n`
              : `${JSON.stringify(request)}\n`,
          ),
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

    const replies = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const byId = (id: unknown) => replies.find((reply) => reply["id"] === id);

    expect(replies).toHaveLength(7);
    expect(replies.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {
        isError: false,
        content: [{ type: "text", text: '{"value":1}' }],
      },
    });
    expect(byId(1)).toMatchObject({
      result: {
        protocolVersion: "2025-03-26",
        serverInfo: { name: "fixture", version: "1" },
      },
    });
    expect(byId(2)).toMatchObject({
      result: { tools: [{ name: "slow" }, { name: "broken" }] },
    });
    expect(byId(4)).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
    expect(byId(5)).toEqual({
      jsonrpc: "2.0",
      id: 5,
      result: {
        isError: true,
        content: [
          { type: "text", text: "The tool failed. Report it to the operator." },
        ],
      },
    });
    expect(byId(null)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32_600, message: "Invalid request" },
    });
    expect(byId(6)).toEqual({
      jsonrpc: "2.0",
      id: 6,
      error: { code: -32_601, message: "Method or tool not found" },
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 30_000);
