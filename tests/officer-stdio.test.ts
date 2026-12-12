import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { dispatchOfficerRequests } from "../scripts/officer-stdio";

function request(method: string, id?: number | string, params?: object) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function call(id: number | string, name: string, args?: unknown) {
  return request("tools/call", id, { name, arguments: args });
}

function tool(name: string) {
  return { name, description: name, inputSchema: { type: "object" } };
}

function findReply(replies: object[], id: number | string | null) {
  return replies.find((reply) => "id" in reply && reply.id === id);
}

test("officer tools answer MCP and hide a failed call's error while another call is held", async () => {
  const release = Promise.withResolvers<void>();
  const brokenReplied = Promise.withResolvers<void>();
  const replies: object[] = [];

  async function* lines() {
    try {
      yield request("initialize", 1, {});
      yield request("tools/list", 2);
      yield call(3, "slow", { value: 1 });
      yield request("ping", 4);
      yield call(5, "broken");
      yield request("notifications/initialized");
      yield "not json";
      yield call(6, "other");
      await brokenReplied.promise;
    } finally {
      release.resolve();
    }
  }

  await dispatchOfficerRequests(
    "fixture",
    [tool("slow"), tool("broken")],
    async (name, args) => {
      if (name === "broken") {
        throw new Error("private detail");
      }

      await release.promise;

      return { isError: false, text: JSON.stringify(args) };
    },
    {
      lines: lines(),
      write(reply) {
        replies.push(reply);

        if ("id" in reply && reply.id === 5) {
          brokenReplied.resolve();
        }
      },
    },
  );

  expect(replies).toHaveLength(7);
  expect(replies.at(-1)).toEqual({
    jsonrpc: "2.0",
    id: 3,
    result: {
      isError: false,
      content: [{ type: "text", text: '{"value":1}' }],
    },
  });
  expect(findReply(replies, 1)).toMatchObject({
    result: {
      protocolVersion: "2025-03-26",
      serverInfo: { name: "fixture", version: "1" },
    },
  });
  expect(findReply(replies, 2)).toMatchObject({
    result: { tools: [{ name: "slow" }, { name: "broken" }] },
  });
  expect(findReply(replies, 4)).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
  expect(findReply(replies, 5)).toEqual({
    jsonrpc: "2.0",
    id: 5,
    result: {
      isError: true,
      content: [
        { type: "text", text: "The tool failed. Report it to the operator." },
      ],
    },
  });
  expect(findReply(replies, null)).toEqual({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32_600, message: "Invalid request" },
  });
  expect(findReply(replies, 6)).toEqual({
    jsonrpc: "2.0",
    id: 6,
    error: { code: -32_601, message: "Method or tool not found" },
  });
});

test("a rejected keyed call hands off to the second call before a third can run", async () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const started: unknown[] = [];
  const replies: object[] = [];

  async function* lines() {
    try {
      yield call(1, "ordered", 1);
      yield call(2, "ordered", 2);
      expect(started).toEqual([1]);
      first.reject(new Error("private detail"));
      await secondStarted.promise;

      yield call(3, "ordered", 3);
      yield request("ping", 4);
      expect(findReply(replies, 4)).toEqual({
        jsonrpc: "2.0",
        id: 4,
        result: {},
      });
      expect(started).toEqual([1, 2]);
    } finally {
      first.resolve();
      second.resolve();
    }
  }

  await dispatchOfficerRequests(
    "fixture",
    [tool("ordered")],
    {
      prepare: (_tool, args) => ({
        key: "demo",
        async run() {
          started.push(args);

          if (args === 1) {
            await first.promise;
          } else if (args === 2) {
            secondStarted.resolve();
            await second.promise;
          }

          return { isError: false, text: "done" };
        },
      }),
    },
    { lines: lines(), write: (reply) => replies.push(reply) },
  );

  expect(started).toEqual([1, 2, 3]);
  expect(replies).toMatchObject([
    { id: 1, result: { isError: true } },
    { id: 4, result: {} },
    { id: 2, result: { isError: false } },
    { id: 3, result: { isError: false } },
  ]);
});

test("cancelling a queued call frees both waiting limits without starting it or replying", async () => {
  const release = Promise.withResolvers<void>();
  const started: unknown[] = [];
  const replies: object[] = [];
  let running = 0;
  let peak = 0;

  async function* lines() {
    try {
      for (let id = 1; id <= 72; id += 1) {
        const name = id === 1 || id >= 65 ? "same-key" : "other";

        yield call(id === 68 ? "queued-68" : id, name, id);
      }

      yield call(73, "same-key", 73);
      yield call(74, "other", 74);
      yield request("notifications/cancelled", undefined, { requestId: 1 });
      yield request("notifications/cancelled", undefined, {
        requestId: "queued-68",
      });
      yield call(75, "same-key", 75);
      yield request("ping", 76);
      expect(started).toHaveLength(8);
      expect(findReply(replies, 73)).toMatchObject({
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Too many waiting calls for this key (limit 8). Try again later.",
            },
          ],
        },
      });
      expect(findReply(replies, 74)).toMatchObject({
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Too many waiting tool calls (limit 64). Try again later.",
            },
          ],
        },
      });
      expect(findReply(replies, 75)).toBeUndefined();
      expect(findReply(replies, 76)).toEqual({
        jsonrpc: "2.0",
        id: 76,
        result: {},
      });
    } finally {
      release.resolve();
    }
  }

  await dispatchOfficerRequests(
    "fixture",
    [tool("same-key"), tool("other")],
    {
      prepare: (name, args) => ({
        key: name === "same-key" ? name : undefined,
        async run() {
          started.push(args);
          running += 1;
          peak = Math.max(peak, running);
          await release.promise;
          running -= 1;

          return { isError: false, text: "done" };
        },
      }),
    },
    { lines: lines(), write: (reply) => replies.push(reply) },
  );

  expect(peak).toBe(8);
  expect(started).toEqual([
    ...Array.from({ length: 72 }, (_, index) => index + 1).filter(
      (id) => id !== 68,
    ),
    75,
  ]);
  expect(findReply(replies, "queued-68")).toBeUndefined();
  expect(findReply(replies, 1)).toMatchObject({ result: { isError: false } });
  expect(findReply(replies, 75)).toMatchObject({ result: { isError: false } });
  expect(replies).toHaveLength(75);
});

test("a free slot starts the oldest eligible call while the queue head stays blocked", async () => {
  const releaseOne = Promise.withResolvers<void>();
  const releaseRest = Promise.withResolvers<void>();
  const started: unknown[] = [];
  const initialCalls = [1, 2, 3, 4, 5, 6, 7, 8];

  async function* lines() {
    try {
      for (const id of initialCalls) {
        yield call(id, "ordered", id);
      }

      yield call(9, "ordered", 9);
      yield call(10, "ordered", 10);
      yield call(11, "ordered", 11);
      expect(started).toEqual(initialCalls);

      releaseOne.resolve();
      await setImmediate();
      expect(started).toEqual([...initialCalls, 10]);
    } finally {
      releaseOne.resolve();
      releaseRest.resolve();
    }
  }

  await dispatchOfficerRequests(
    "fixture",
    [tool("ordered")],
    {
      prepare: (_tool, args) => ({
        key: args === 9 ? "1" : String(args),
        async run() {
          started.push(args);
          await (args === 2 ? releaseOne.promise : releaseRest.promise);

          return { isError: false, text: "done" };
        },
      }),
    },
    { lines: lines(), write() {} },
  );

  expect(started).toHaveLength(11);
});
