import { Result, Schema } from "effect";

export const initialOfficerProtocolVersion = "2025-03-26";

const versions = new Set([
  initialOfficerProtocolVersion,
  "2025-06-18",
  "2025-11-25",
]);

export function officerProtocolVersion(requested: string | undefined) {
  return requested && versions.has(requested)
    ? requested
    : initialOfficerProtocolVersion;
}

export const decodeOfficerRequest = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(
        Schema.NullOr(Schema.Union([Schema.String, Schema.Finite])),
      ),
      method: Schema.String,
      params: Schema.optionalKey(
        Schema.Struct({
          protocolVersion: Schema.optionalKey(Schema.String),
          name: Schema.optionalKey(Schema.String),
          arguments: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
);

export async function* officerRequestLines(limit: number) {
  let pending = Buffer.alloc(0);
  const reader = Bun.stdin.stream().getReader();

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) {
        if (pending.length > 0) {
          yield pending.toString("utf8");
        }

        return;
      }

      const bytes = Buffer.from(chunk.value);
      let start = 0;

      while (start < bytes.length) {
        const end = bytes.indexOf(10, start) + 1;
        const piece = bytes.subarray(start, end === 0 ? bytes.length : end);

        if (pending.length + piece.length > limit) {
          await reader.cancel();

          return;
        }

        pending = Buffer.concat([pending, piece]);

        if (!end) {
          break;
        }

        yield pending.toString("utf8");
        pending = Buffer.alloc(0);
        start = end;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

type OfficerTool = { name: string; description: string; inputSchema: object };

/**
 * Answer MCP requests on standard input for `tools`, one at a time. `call`
 * runs a listed tool and returns the text for the officer.
 */
export async function serveOfficerTools(
  server: string,
  tools: readonly OfficerTool[],
  call: (
    name: string,
    args: unknown,
  ) => Promise<{ isError: boolean; text: string }>,
) {
  for await (const line of officerRequestLines(8192)) {
    const parsed = decodeOfficerRequest(line);

    if (Result.isFailure(parsed)) {
      console.log(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32_600, message: "Invalid request" },
        }),
      );
      continue;
    }

    const { id, method, params } = parsed.success;

    if (id === undefined) {
      continue;
    }

    const reply = { jsonrpc: "2.0", id };
    const name = params?.name;

    if (method === "initialize") {
      console.log(
        JSON.stringify({
          ...reply,
          result: {
            protocolVersion: officerProtocolVersion(params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: { name: server, version: "1" },
          },
        }),
      );
    } else if (method === "tools/list") {
      console.log(JSON.stringify({ ...reply, result: { tools } }));
    } else if (method === "ping") {
      console.log(JSON.stringify({ ...reply, result: {} }));
    } else if (
      method === "tools/call" &&
      name !== undefined &&
      tools.some((tool) => tool.name === name)
    ) {
      const { isError, text } = await call(name, params?.arguments);

      console.log(
        JSON.stringify({
          ...reply,
          result: { isError, content: [{ type: "text", text }] },
        }),
      );
    } else {
      console.log(
        JSON.stringify({
          ...reply,
          error: { code: -32_601, message: "Method or tool not found" },
        }),
      );
    }
  }
}
