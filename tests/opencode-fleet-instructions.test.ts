import { expect, test } from "bun:test";
import { OpenCode } from "@opencode/client";
import { syncFleetInstructions } from "../src/backends/opencode/instruction-context";
import { createBackend } from "../src/backends/factory";
import { fleetInstructions } from "../src/coordination/fleet/fleet-policy";

const policy = fleetInstructions(
  {
    role: "captain",
    capabilities: ["read_code", "implement"],
    humanAccounts: ["operator"],
    agentAccounts: [],
    assignedCheckout: "/workspace",
  },
  "irc",
);

function fixture() {
  const values = new Map<string, unknown>();
  const writes: string[] = [];
  let refuse = false;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const match =
        /^\/api\/experimental\/session\/(ses_\w+)\/instructions\/entries(\/stargate\.fleet)?$/.exec(
          new URL(request.url).pathname,
        );

      const session = match?.[1];

      if (!session) {
        return new Response(null, { status: 404 });
      }

      if (!match[2] && request.method === "GET") {
        return Response.json({
          data: [
            { key: "other", value: "leave intact" },
            ...(values.has(session)
              ? [{ key: "stargate.fleet", value: values.get(session) }]
              : []),
          ],
        });
      }

      writes.push(request.method);

      if (!refuse && match[2]) {
        if (request.method === "PUT") {
          const body: unknown = await request.json();

          if (body && typeof body === "object" && "value" in body) {
            values.set(session, body.value);
          }
        } else if (request.method === "DELETE") {
          values.delete(session);
        }
      }

      return new Response(null, { status: 204 });
    },
  });

  return {
    url: server.url.href,
    writes,
    values,
    refuse: () => {
      refuse = true;
    },
    [Symbol.dispose]: () => server.stop(true),
  };
}

test("a fresh client reuses only the exact policy on that pin and restores missing context", async () => {
  using f = fixture();

  const sync = (session: string, value?: string) =>
    syncFleetInstructions(
      OpenCode.make({ baseUrl: f.url }),
      session,
      value,
      AbortSignal.timeout(2000),
    );

  expect(await sync("ses_one", policy)).toBe(true);
  expect(f.values.get("ses_one")).toBe(policy);
  expect(await sync("ses_one", policy)).toBe(true);
  expect(f.writes).toEqual(["PUT"]);
  f.values.clear();
  expect(await sync("ses_one", policy)).toBe(true);
  expect(await sync("ses_two", "another role")).toBe(true);
  expect(f.writes).toEqual(["PUT", "PUT", "PUT"]);
  expect(await sync("ses_empty")).toBe(false);
});

test("changes and removal require a fresh pin, even on retry with a new client", async () => {
  using f = fixture();
  f.values.set("ses_one", policy);

  for (const value of ["changed checkout", undefined, "changed checkout"]) {
    await expect(
      syncFleetInstructions(
        OpenCode.make({ baseUrl: f.url }),
        "ses_one",
        value,
        AbortSignal.timeout(2000),
      ),
    ).rejects.toThrow("fresh OpenCode session");
  }

  expect(f.values.get("ses_one")).toBe(policy);
  expect(f.writes).toEqual([]);
});

test("an unconfirmed policy installation stops admission", async () => {
  using f = fixture();
  f.refuse();
  const client = OpenCode.make({ baseUrl: f.url });

  await expect(
    syncFleetInstructions(client, "ses_one", policy, AbortSignal.timeout(2000)),
  ).rejects.toThrow("Cannot verify");
  await expect(
    syncFleetInstructions(client, "ses_one", policy, AbortSignal.abort()),
  ).rejects.toThrow();
  expect(f.writes).toEqual(["PUT"]);
});

test("a shared pin refuses a previous exclusive policy and uses inline guidance on a clean session", async () => {
  using f = fixture();

  const backend = await createBackend(
    {
      type: "opencode",
      sessionID: "ses_one",
      directory: "/workspace",
      url: f.url,
      headersEnv: {},
      permissions: [],
    },
    { dataDirectory: "/workspace", sharedPin: true },
  );

  try {
    expect(
      await backend.syncFleetInstructions?.(policy, AbortSignal.timeout(2000)),
    ).toBe(false);
    f.values.set("ses_one", policy);
    await expect(
      backend.syncFleetInstructions?.(policy, AbortSignal.timeout(2000)),
    ).rejects.toThrow("fresh OpenCode session");
    expect(f.writes).toEqual([]);
  } finally {
    await backend.close();
  }
});

test("only legacy servers fall back on an unsupported instruction route", async () => {
  let version = "2.2.9";

  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      return new URL(request.url).pathname.includes("instructions")
        ? new Response(null, { status: 404 })
        : Response.json({ version, pid: 1, urls: [], paths: { tmp: "/tmp" } });
    },
  });

  const client = OpenCode.make({ baseUrl: server.url.href });

  const sync = () =>
    syncFleetInstructions(client, "ses_one", policy, AbortSignal.timeout(2000));

  expect(await sync()).toBe(false);
  version = "2.3.2";
  await expect(sync()).rejects.toThrow("Cannot verify");
});
