import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import { ircSchema } from "../src/config";
import { openStore } from "../src/app/open-store";
import { engineerProbeTag } from "../src/transports/irc/engineer-probe";
import { formatMessage } from "../src/transports/irc/protocol";
import { IrcShip } from "../src/transports/irc/ship";
import {
  removeDirectories,
  silent,
  tempDirectory,
} from "./agent-dispatch-fixture";
import { FakeIrcServer, lineOf, until } from "./irc-fixture";

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }

  await removeDirectories();
});

const hex = (digit: string) => digit.repeat(32);

async function officer(raw: Record<string, unknown> = {}) {
  const fake = new FakeIrcServer({
    accounts: { officer: "officer-pass" },
  }).start();

  cleanup.push(() => fake.stop());
  const store = openStore(join(await tempDirectory(), "probe.sqlite"));
  cleanup.push(() => store.close());

  const ship = await IrcShip.create(
    Schema.decodeUnknownSync(ircSchema)({
      id: "officer-ship",
      server: { host: "127.0.0.1", port: fake.port, tls: false },
      account: "officer",
      passwordEnv: "STARGATE_IRC_OFFICER",
      channels: ["#ship"],
      features: { questions: false },
      backend: {
        type: "opencode",
        url: "http://localhost:4096",
        directory: "/workspace",
      },
      ...raw,
    }),
    store,
    silent,
    {
      env: { STARGATE_IRC_OFFICER: "officer-pass" },
      timing: { reconnectMinMs: 20, intervalMs: 5, burst: 10, confirmMs: 250 },
    },
  );

  cleanup.push(() => ship.close());
  const [registration] = ship.registrations;

  if (!registration) {
    throw new Error("missing registration");
  }

  const prompts: string[] = [];
  registration.probeGenerate = async (prompt) => {
    prompts.push(prompt);

    return `secret words ${prompt.split(": ")[1] ?? ""}`;
  };

  fake.setUser("engineer", "chief-engineer");
  ship.start(() => true);
  await until(() => registration.client.inChannel("#ship"), 5000, "joined");

  const probe = (
    value: string,
    options: { account?: string; target?: string; time?: string } = {},
  ) => {
    const line = formatMessage(
      "TAGMSG",
      [options.target ?? registration.client.nick],
      {
        time: options.time ?? new Date().toISOString(),
        account: options.account ?? "chief-engineer",
        [engineerProbeTag]: value,
      },
    );

    fake.sendTo("officer", line.replace(/^(@\S+ )/, "$1:engineer!u@outside "));
  };

  const replies = () =>
    lineOf(fake.received("officer"), "TAGMSG").map((line) => ({
      target: line.params[0],
      value: line.tags.get(engineerProbeTag),
    }));

  return { probe, replies, prompts, store, registration };
}

const config = {
  engineerProbe: { account: "chief-engineer", minIntervalSeconds: 10 },
};

test("answers a fresh private probe without a turn or generated text", async () => {
  const { probe, replies, prompts, store, registration } =
    await officer(config);

  probe(`ask,${hex("a")}`);
  await until(() => replies().length === 1, 5000, "probe answered");
  expect(replies()).toEqual([
    { target: "engineer", value: `ok,${hex("a")},ok` },
  ]);
  expect(prompts).toEqual([`Reply with exactly this token: ${hex("a")}`]);
  expect(JSON.stringify(replies())).not.toContain("secret");
  expect(store.queueCounts(registration.key).queued).toBe(0);

  // Replayed nonce: ignored. A new one inside the interval: busy, no model call.
  probe(`ask,${hex("a")}`);
  probe(`ask,${hex("b")}`);
  await until(() => replies().length === 2, 5000, "busy answered");
  expect(replies()[1]).toEqual({
    target: "engineer",
    value: `unknown,${hex("b")},busy`,
  });
  expect(prompts).toHaveLength(1);
});

test("ignores wrong account, channel, stale time and bad values", async () => {
  const { probe, replies, prompts } = await officer(config);

  probe(`ask,${hex("c")}`, { account: "someone-else" });
  probe(`ask,${hex("d")}`, { target: "#ship" });
  probe(`ask,${hex("e")}`, {
    time: new Date(Date.now() - 60_000).toISOString(),
  });
  probe("ask,XYZ");
  probe(`ok,${hex("f")}`);
  await delay(300);
  expect(replies()).toEqual([]);
  expect(prompts).toEqual([]);
});

test("a registration without engineerProbe ignores the tag", async () => {
  const { probe, replies, prompts } = await officer();

  probe(`ask,${hex("a")}`);
  await delay(300);
  expect(replies()).toEqual([]);
  expect(prompts).toEqual([]);
});

test("busy while one probe is in flight", async () => {
  const { probe, replies, registration } = await officer(config);
  const release = Promise.withResolvers<string>();
  registration.probeGenerate = () => release.promise;

  probe(`ask,${hex("1")}`);
  await delay(100);
  probe(`ask,${hex("2")}`);
  await until(() => replies().length === 1, 5000, "busy answered");
  expect(replies()[0]?.value).toBe(`unknown,${hex("2")},busy`);
  release.resolve(hex("1"));
  await until(() => replies().length === 2, 5000, "probe answered");
  expect(replies()[1]?.value).toBe(`ok,${hex("1")},ok`);
});
