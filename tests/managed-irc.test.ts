import { expect, test } from "bun:test";
import { Schema } from "effect";
import { configSchema, ircSchema } from "../src/config";
import { ManagedAccess } from "../src/transports/irc/managed-access";

const officer = {
  name: "star",
  ircNick: "Star",
  rank: "rearAdmiral",
  socketPath: "/example/api.sock",
  model: "example",
};

const fleetPolicy = {
  permissionSource: "subspace",
  role: "rear_admiral",
  assignedCheckout: "/workspace",
  capabilities: ["read_code"],
};

const registration = {
  id: "starbase",
  account: "star",
  passwordEnv: "TEST_IRC",
  server: { host: "127.0.0.1", port: 6667, tls: false },
  channels: ["#starbase"],
  fleetPolicy,
  backend: {
    type: "opencode",
    url: "http://localhost:4096",
    directory: "/workspace",
    sessionID: "ses_example",
  },
};

const roster = { humanAccounts: ["human"], agentAccounts: ["star", "captain"] };

test("managed IRC requires an enabled officer with matching rank, nick and socket and no explicit lists", () => {
  const decode = Schema.decodeUnknownSync(configSchema);
  const config = { bots: [], irc: [registration], dataDirectory: "/example" };

  const subspaceAgents = {
    enabled: true,
    api: { baseUrl: "https://api.example.test" },
    enrolment: { tokenEnv: "TEST_TOKEN" },
    officers: [officer],
  };

  expect(decode({ ...config, subspaceAgents }).irc[0]?.fleetPolicy?.role).toBe(
    "rear_admiral",
  );
  expect(() => decode(config)).toThrow();
  expect(() =>
    decode({
      ...config,
      subspaceAgents: { ...subspaceAgents, enabled: false },
    }),
  ).toThrow();

  for (const fields of [
    { ircNick: "other" },
    { rank: "captain", ship: "flagship" },
    { socketPath: undefined },
  ]) {
    expect(() =>
      decode({
        ...config,
        subspaceAgents: {
          ...subspaceAgents,
          officers: [{ ...officer, ...fields }],
        },
      }),
    ).toThrow();
  }

  for (const lists of [
    { agentAccounts: [] },
    { humanAccounts: [] },
    { agentAccounts: ["star"] },
  ]) {
    expect(() =>
      Schema.decodeUnknownSync(ircSchema)({
        ...registration,
        fleetPolicy: { ...fleetPolicy, ...lists },
      }),
    ).toThrow();
  }
});

test("managed IRC expires grants and clears the synchronous policy immediately on failure", async () => {
  let now = 0;
  let down = false;

  const grants = new ManagedAccess(
    async () => {
      if (down) {
        throw new Error("unavailable");
      }

      return roster;
    },
    () => now,
  );

  const config = grants.bind(Schema.decodeUnknownSync(ircSchema)(registration));
  const signal = AbortSignal.timeout(2000);
  expect(await grants.refresh(signal)).toBe(true);
  expect(config.fleetPolicy?.humanAccounts).toEqual(["human"]);
  expect(config.access.peerCaptains).toEqual(["captain"]);
  now = 10_000;
  expect(config.fleetPolicy?.humanAccounts).toEqual([]);
  expect(config.access.peerCaptains).toEqual([]);
  expect(await grants.refresh(signal)).toBe(true);
  down = true;
  expect(await grants.refresh(signal)).toBe(false);
  expect(config.fleetPolicy?.agentAccounts).toEqual([]);
  expect(config.access.peerCaptains).toEqual([]);
});

test("managed IRC batches a noisy sender without consuming a member or delivery check", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let reads = 0;

  const grants = new ManagedAccess(async () => {
    if (++reads === 1) {
      started.resolve();
      await finish.promise;
    }

    return reads === 1 ? roster : { ...roster, humanAccounts: [] };
  });

  const signal = AbortSignal.timeout(2500);
  const accepted: string[] = [];

  const receive = (account: string) =>
    grants.receive(
      { tags: new Map([["account", account]]), command: "PRIVMSG", params: [] },
      signal,
      () => {
        accepted.push(account);
      },
    );

  const burst = Array.from({ length: 250 }, () => receive("unknown"));
  burst.push(receive("human"));
  await started.promise;
  const later = receive("human");
  const delivery = grants.refresh(signal);
  finish.resolve();
  await Promise.all([...burst, later]);
  expect(await delivery).toBe(true);
  expect(accepted).toEqual(["human"]);
  expect(reads).toBe(3);
});
