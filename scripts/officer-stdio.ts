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

const requestIdSchema = Schema.Union([Schema.String, Schema.Finite]);
const decodeRequestId = Schema.decodeUnknownResult(requestIdSchema);

export const decodeOfficerRequest = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.NullOr(requestIdSchema)),
      method: Schema.String,
      params: Schema.optionalKey(
        Schema.Struct({
          protocolVersion: Schema.optionalKey(Schema.String),
          name: Schema.optionalKey(Schema.String),
          arguments: Schema.optionalKey(Schema.Unknown),
          requestId: Schema.optionalKey(Schema.Unknown),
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

type ToolReply = { isError: boolean; text: string };

type ToolError = { isError: true; text: string };

type OfficerToolCall = (name: string, args: unknown) => Promise<ToolReply>;

type DeferredToolCall = () => Promise<ToolReply>;

type PreparedToolCall = { key: string | undefined; run: DeferredToolCall };

type PrepareToolCall = (
  name: string,
  args: unknown,
) => PreparedToolCall | ToolError;

type ToolHandler = OfficerToolCall | { prepare: PrepareToolCall };

type RequestId = string | number | null;

type ToolRequest = { id: RequestId; name: string; args: unknown };

type ToolEvent = { call: ToolRequest } | { cancel: string | number };

type QueuedToolCall = PreparedToolCall & { id: RequestId };

type OfficerReply = { jsonrpc: "2.0"; id: RequestId } & (
  | { result: unknown }
  | { error: { code: number; message: string } }
);

const runningLimit = 8;
const waitingPerKey = 8;
const waitingTotal = 64;

const toolFailure: ToolError = {
  isError: true,
  text: "The tool failed. Report it to the operator.",
};

function officerRequest(
  line: string,
  server: string,
  tools: readonly OfficerTool[],
): OfficerReply | ToolEvent | undefined {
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
    if (method === "notifications/cancelled") {
      const requestId = decodeRequestId(params?.requestId);

      if (Result.isSuccess(requestId)) {
        return { cancel: requestId.success };
      }
    }

    return;
  }

  const reply = { jsonrpc: "2.0", id } as const;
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
    return { call: { id, name, args: params?.arguments } };
  }

  return {
    ...reply,
    error: { code: -32_601, message: "Method or tool not found" },
  };
}

async function runOrderedToolCalls(
  events: AsyncIterable<ToolEvent>,
  prepare: PrepareToolCall,
  execute: (id: RequestId, run: DeferredToolCall) => Promise<void>,
  reject: (id: RequestId, error: ToolError) => void,
) {
  const activeKeys = new Set<string>();
  const running = new Set<Promise<void>>();
  const waiting: QueuedToolCall[] = [];

  function start({ id, key, run }: QueuedToolCall) {
    if (key !== undefined) {
      activeKeys.add(key);
    }

    const task = execute(id, run);
    running.add(task);

    function complete() {
      running.delete(task);

      if (key !== undefined) {
        activeKeys.delete(key);
      }

      // One slot opened. Skip calls whose keys still have an active call.
      const index = waiting.findIndex(
        (entry) => entry.key === undefined || !activeKeys.has(entry.key),
      );

      const next = waiting[index];

      if (next) {
        waiting.splice(index, 1);
        start(next);
      }
    }

    void task.then(complete, complete);
  }

  for await (const event of events) {
    if ("cancel" in event) {
      const index = waiting.findIndex((entry) => entry.id === event.cancel);

      if (index !== -1) {
        // The MCP client has cancelled the request and discarded its result.
        waiting.splice(index, 1);
      }

      continue;
    }

    const { id, name, args } = event.call;
    let prepared: ReturnType<PrepareToolCall>;

    try {
      prepared = prepare(name, args);
    } catch {
      reject(id, toolFailure);
      continue;
    }

    if ("isError" in prepared) {
      reject(id, prepared);
      continue;
    }

    const { key } = prepared;
    const entry = { id, ...prepared };

    if (
      running.size < runningLimit &&
      (key === undefined || !activeKeys.has(key))
    ) {
      start(entry);
      continue;
    }

    if (
      key !== undefined &&
      waiting.filter((entry) => entry.key === key).length >= waitingPerKey
    ) {
      reject(id, {
        isError: true,
        text: `Too many waiting calls for this key (limit ${waitingPerKey}). Try again later.`,
      });
    } else if (waiting.length >= waitingTotal) {
      reject(id, {
        isError: true,
        text: `Too many waiting tool calls (limit ${waitingTotal}). Try again later.`,
      });
    } else {
      waiting.push(entry);
    }
  }

  // An accepted call can still be waiting when the client closes stdin.
  while (running.size > 0) {
    await Promise.race(running);
  }
}

export async function dispatchOfficerRequests(
  server: string,
  tools: readonly OfficerTool[],
  handler: ToolHandler,
  io: { lines: AsyncIterable<string>; write: (reply: OfficerReply) => void },
) {
  async function* events() {
    for await (const line of io.lines) {
      const request = officerRequest(line, server, tools);

      if (request && "jsonrpc" in request) {
        io.write(request);
      } else if (request) {
        yield request;
      }
    }
  }

  function respond(id: RequestId, outcome: ToolReply) {
    io.write({
      jsonrpc: "2.0",
      id,
      result: {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.text }],
      },
    });
  }

  async function execute(id: RequestId, run: DeferredToolCall) {
    let outcome: ToolReply = toolFailure;

    try {
      outcome = await run();
    } catch {
      // Keep the generic message: the error may hold private detail.
    }

    respond(id, outcome);
  }

  if (typeof handler !== "function") {
    await runOrderedToolCalls(events(), handler.prepare, execute, respond);

    return;
  }

  async function* calls() {
    for await (const event of events()) {
      if ("call" in event) {
        yield event.call;
      }
    }
  }

  await runBounded(calls(), runningLimit, ({ id, name, args }) =>
    execute(id, () => handler(name, args)),
  );
}

/**
 * Answer MCP requests on stdin. A prepare handler can reject invalid arguments
 * immediately or return a deferred call to serialise with others of the same key.
 */
export async function serveOfficerTools(
  server: string,
  tools: readonly OfficerTool[],
  handler: ToolHandler,
) {
  await dispatchOfficerRequests(server, tools, handler, {
    lines: officerRequestLines(8192),
    write(reply) {
      console.log(JSON.stringify(reply));
    },
  });
}
