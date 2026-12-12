import { Result, Schema } from "effect";
import { runBounded } from "./officer-socket";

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

type OfficerToolCall = (
  name: string,
  args: unknown,
) => Promise<{ isError: boolean; text: string }>;

async function officerReply(
  line: string,
  server: string,
  tools: readonly OfficerTool[],
  call: OfficerToolCall,
) {
  const parsed = decodeOfficerRequest(line);

  if (Result.isFailure(parsed)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32_600, message: "Invalid request" },
    };
  }

  const { id, method, params } = parsed.success;

  if (id === undefined) {
    return;
  }

  const reply = { jsonrpc: "2.0", id };
  const name = params?.name;

  if (method === "initialize") {
    return {
      ...reply,
      result: {
        protocolVersion: officerProtocolVersion(params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: { name: server, version: "1" },
      },
    };
  }

  if (method === "tools/list") {
    return { ...reply, result: { tools } };
  }

  if (method === "ping") {
    return { ...reply, result: {} };
  }

  if (
    method === "tools/call" &&
    name !== undefined &&
    tools.some((tool) => tool.name === name)
  ) {
    let outcome = {
      isError: true,
      text: "The tool failed. Report it to the operator.",
    };

    try {
      outcome = await call(name, params?.arguments);
    } catch {
      // Keep the generic message: the error may hold private detail.
    }

    return {
      ...reply,
      result: {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.text }],
      },
    };
  }

  return {
    ...reply,
    error: { code: -32_601, message: "Method or tool not found" },
  };
}

/**
 * Answer MCP requests on standard input for `tools`, up to eight at once, so
 * that a slow call holds up neither the others nor a ping. `call` runs a
 * listed tool and returns the text for the officer.
 */
export async function serveOfficerTools(
  server: string,
  tools: readonly OfficerTool[],
  call: OfficerToolCall,
) {
  await runBounded(officerRequestLines(8192), 8, async (line) => {
    const reply = await officerReply(line, server, tools, call);

    if (reply) {
      console.log(JSON.stringify(reply));
    }
  });
}
