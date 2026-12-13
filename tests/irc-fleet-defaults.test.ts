import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result, Schema } from "effect";
import {
  checkInTarget,
  effectiveIrcConfig,
  ircSchema,
} from "../src/config/composition";
import {
  peerIrcDisconnected,
  peerRecipientUnconfirmed,
  sendFleetPeerMessage,
} from "../src/coordination/fleet/fleet-irc";
import { IrcUnavailable } from "../src/transports/irc/client";
import {
  FleetError,
  peerMessageInputSchema,
} from "../src/coordination/fleet/protocol";
import { fleetInstructions } from "../src/coordination/fleet/fleet-policy";
import {
  fold,
  formatMessage,
  parseMessage,
} from "../src/transports/irc/protocol";
import {
  type IrcMember,
  ircResultJobAllowed,
  routeIrcMessage,
  withinLimits,
} from "../src/transports/irc/routing";
import { settingsIssues } from "../src/config/settings-schema";
import { addBot, readConfiguration } from "../src/app/setup";

const cleanup: string[] = [];

afterEach(async () => {
  for (const path of cleanup.splice(0)) {
    await rm(path, { recursive: true, force: true });
  }
});

function effective(input: unknown) {
  return effectiveIrcConfig(Schema.decodeUnknownSync(ircSchema)(input));
}

function input(account = "excelsior") {
  const names = ["atlas", "excelsior", "pelican", "copernicus", "andromeda"];

  return {
    id: account,
    account,
    server: { host: "127.0.0.1", port: 6667, tls: false },
    passwordEnv: "FIXTURE_PASSWORD",
    channels: [account === "atlas" ? "#starbase" : `#${account}`],
    fleetChannels: {
      home: account === "atlas" ? "#starbase" : `#${account}`,
      command: "#command",
    },
    fleetPolicy: {
      role: account === "atlas" ? "rear_admiral" : "captain",
      humanAccounts: ["jac"],
      agentAccounts: names.filter((name) => name !== account),
      assignedCheckout: "/workspace",
      capabilities: ["read_code", "dispatch"],
    },
    fleetControl: {
      socketPath: "/tmp/fixture.sock",
      statePath: "/tmp/fixture.sqlite",
      results: true,
      targets: names
        .filter((name) => name !== account)
        .map((name) => ({
          id: name,
          account: name,
          role: name === "atlas" ? "rear_admiral" : "captain",
          channel: name === "atlas" ? `#${account}` : `#${name}`,
          sessionID: `ses_${name}`,
        })),
    },
    backend: {
      type: "opencode",
      url: "http://localhost:4096",
      directory: "/workspace",
      sessionID: `ses_${account}`,
    },
  };
}

/** A registered IRC client double for peer DMs; tests override what they probe. */
function peerClient(
  config: ReturnType<typeof effective>,
  overrides: Partial<Parameters<typeof sendFleetPeerMessage>[1]> = {},
): Parameters<typeof sendFleetPeerMessage>[1] {
  return {
    fold,
    inChannel: (channel: string) => config.channels.includes(channel),
    verifiedNick: async () => {
      throw new Error("Unexpected WHOIS");
    },
    recipientGuard: () => () => true,
    registered: true,
    waitReady: async () => {},
    budget: () => 300,
    multiline: undefined,
    privmsg: async () => {
      throw new Error("Unexpected message");
    },
    sendBatch: async () => {
      throw new Error("Expected one message");
    },
    ...overrides,
  };
}

test("peer DM uses the verified current nick and sends only to the selected room", async () => {
  const config = effective(input());

  const target = config.fleetControl?.targets.find(
    ({ id }) => id === "pelican",
  );

  if (!target) {
    throw new Error("Missing test target");
  }

  const sent: [string, string][] = [];

  const client = peerClient(config, {
    verifiedNick: async (account: string) => {
      expect(account).toBe("pelican");

      return "pelican-current";
    },
    privmsg: async (channel, text, _tags, guard) => {
      expect(guard?.()).toBe(true);
      sent.push([channel, text]);
    },
  });

  for (const via of ["ship", "command"]) {
    const message = Schema.decodeUnknownSync(peerMessageInputSchema)({
      op: "send",
      to: "pelican",
      text: "Hello from Excelsior",
      via,
    });

    await sendFleetPeerMessage(
      () => config,
      client,
      target,
      message,
      () => true,
      AbortSignal.timeout(1000),
    );
  }

  expect(sent).toEqual([
    ["#pelican", "@pelican @pelican-current: Hello from Excelsior"],
    ["#command", "@pelican @pelican-current: Hello from Excelsior"],
  ]);

  const message = Schema.decodeUnknownSync(peerMessageInputSchema)({
    op: "send",
    to: "pelican",
    text: "Hello",
    via: "command",
  });

  const denied = {
    ...config,
    access: { ...config.access, deniedChannels: ["#command"] },
  };

  await expect(
    sendFleetPeerMessage(
      () => denied,
      client,
      target,
      message,
      () => true,
      AbortSignal.timeout(1000),
    ),
  ).rejects.toThrow("unavailable");

  expect(() =>
    Schema.decodeUnknownSync(peerMessageInputSchema)({
      op: "send",
      to: "pelican",
      text: "Also @copernicus",
      via: "command",
    }),
  ).toThrow();
  let live = config;

  const reloading = {
    ...client,
    async verifiedNick(account: string) {
      const nick = await client.verifiedNick(account);
      live = denied;

      return nick;
    },
  };

  await expect(
    sendFleetPeerMessage(
      () => live,
      reloading,
      target,
      message,
      () => true,
      AbortSignal.timeout(1000),
    ),
  ).rejects.toThrow("no longer allowed");

  expect(sent).toHaveLength(2);
});

test("a peer DM says whether the recipient or this gateway's IRC connection is unavailable", async () => {
  const config = effective(input());

  const target = config.fleetControl?.targets.find(
    ({ id }) => id === "pelican",
  );

  if (!target) {
    throw new Error("Missing test target");
  }

  const sent: string[] = [];

  const client = peerClient(config, {
    privmsg: async (_channel, text) => {
      sent.push(text);
    },
  });

  const message = Schema.decodeUnknownSync(peerMessageInputSchema)({
    op: "send",
    to: "pelican",
    text: "Hello",
    via: "ship",
  });

  const rows = [
    {
      registered: true,
      error: new Error("IRC recipient is not online under that account"),
      text: peerRecipientUnconfirmed,
    },
    {
      registered: true,
      error: new Error("IRC account lookup timed out"),
      text: peerRecipientUnconfirmed,
    },
    // The client clears registration before it rejects with IrcUnavailable.
    {
      registered: false,
      error: new IrcUnavailable(),
      text: peerIrcDisconnected,
    },
  ];

  for (const row of rows) {
    const failure = await sendFleetPeerMessage(
      () => config,
      {
        ...client,
        registered: row.registered,
        verifiedNick: async (): Promise<string> => {
          throw row.error;
        },
      },
      target,
      message,
      () => true,
      AbortSignal.timeout(1000),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(FleetError);
    expect(failure).toHaveProperty("message", row.text);
  }

  const cancelled = new AbortController();
  cancelled.abort();

  const aborted = await sendFleetPeerMessage(
    () => config,
    {
      ...client,
      verifiedNick: async (): Promise<string> => {
        throw new Error("IRC account lookup timed out");
      },
    },
    target,
    message,
    () => true,
    cancelled.signal,
  ).catch((error: unknown) => error);

  // A gone caller gets its own abort reason, not a WHOIS or peer-DM refusal.
  expect(aborted).toBe(cancelled.signal.reason);
  expect(sent).toEqual([]);
});

test("a peer DM wakes only its explicitly addressed captain, even when the body names another", () => {
  for (const results of [true, false]) {
    const receive = (
      account: string,
      currentNick: string,
      channel: string,
      text = "@pelican @pelican-current: Please ask copernicus",
    ) => {
      const raw = input(account);

      const config = effective({
        ...raw,
        fleetControl: { ...raw.fleetControl, results },
      });

      const message = parseMessage(
        formatMessage("PRIVMSG", [channel, text], {
          account: "excelsior",
          bot: "",
          msgid: "peer-dm-single-recipient",
        }).replace(/^(@\S+ )/, "$1:excelsior!u@fixture "),
      );

      if (!message) {
        throw new Error("Invalid IRC fixture");
      }

      return routeIrcMessage(message, {
        config,
        member: {
          id: account,
          key: account,
          account,
          nick: account,
          channels: config.channels,
          role: "captain",
        },
        currentNick,
        fold,
        now: () => 1,
        sent: () => false,
        joined: () => true,
      });
    };

    for (const channel of ["#pelican", "#command"]) {
      expect(receive("pelican", "pelican-current", channel)?.sender).toBe(
        "captain",
      );
      expect(receive("copernicus", "copernicus", channel)).toBeUndefined();
      expect(
        receive(
          "copernicus",
          "copernicus",
          channel,
          "@alice: can @copernicus check this?",
        )?.sender,
      ).toBe("captain");
    }
  }
});

test("configured fleet defaults join only enrolled target channels and apply role-aware wake rules", () => {
  for (const account of [
    "atlas",
    "excelsior",
    "pelican",
    "copernicus",
    "andromeda",
  ]) {
    const raw = input(account);
    const original = structuredClone(raw);
    const config = effective(raw);
    expect(raw).toEqual(original);
    expect([...config.channels].sort()).toEqual(
      [
        ...(account === "atlas" ? ["#starbase"] : []),
        "#command",
        "#excelsior",
        "#pelican",
        "#copernicus",
        "#andromeda",
      ].sort(),
    );
    expect(config.access.channelRequests).toBe("nick-mention");
    expect(config.access.allowedAccounts).toBeUndefined();
    expect(config.access.peerCaptains).toEqual(raw.fleetPolicy.agentAccounts);
    expect(config.access.humanWakeChannels).toEqual(
      account === "atlas"
        ? [{ channel: "#starbase", replies: "all" }]
        : [
            { channel: `#${account}`, replies: "all" },
            { channel: "#command", replies: "participating" },
          ],
    );
    expect(config.channels).not.toContain("#unrelated");

    if (!config.fleetPolicy) {
      throw new Error("Missing fixture fleet policy");
    }

    expect(fleetInstructions(config.fleetPolicy)).toContain(
      "stargate_mail and plain stargate_dm address your local captain and crew",
    );
  }
});

test("explicit wake/denies/caps stay authoritative; unknown fleet identities do not add membership", () => {
  const raw = input();
  raw.fleetControl.targets.push({
    id: "outsider",
    account: "outsider",
    role: "captain",
    channel: "#unrelated",
    sessionID: "ses_outsider",
  });

  const config = effective({
    ...raw,
    access: {
      humanWakeChannels: [],
      deniedAccounts: ["pelican"],
      deniedChannels: ["#pelican"],
      peerTurnsPerHour: 0,
    },
  });

  expect(config.channels).not.toContain("#unrelated");
  expect(config.access.humanWakeChannels).toEqual([]);
  expect(config.access.deniedAccounts).toEqual(["pelican"]);
  expect(config.access.deniedChannels).toEqual(["#pelican"]);
  expect(config.access.peerTurnsPerHour).toBe(0);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...raw,
        fleetChannels: { home: "#command", command: "#COMMAND" },
      }),
    ),
  ).toBe(false);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...raw,
        channels: ["#excelsior", "#EXCELSIOR"],
      }),
    ),
  ).toBe(false);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...raw,
        audit: { channel: "#pelican" },
      }),
    ),
  ).toBe(false);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({ ...raw, fleetPolicy: undefined }),
    ),
  ).toBe(false);
});

test("results-mode peer context requires an enrolled explicit current nick and never accepts a reserved dispatch label", () => {
  const config = effective(input("atlas"));

  const member: IrcMember = {
    id: "atlas",
    key: "atlas",
    account: "atlas",
    nick: "atlas",
    channels: config.channels,
    role: "captain",
  };

  const context = {
    config,
    member,
    currentNick: "atlas",
    fold,
    now: () => 1,
    sent: () => false,
    joined: () => true,
  };

  for (const text of ["@atlas: peer contact", "@atlas, peer contact"]) {
    const message = parseMessage(
      formatMessage("PRIVMSG", ["#pelican", text], {
        account: "pelican",
        bot: "",
        msgid: "peer-request",
      }).replace(/^(@\S+ )/, "$1:pelican!u@fixture "),
    );

    if (!message) {
      throw new Error("Invalid fixture");
    }

    const admission = routeIrcMessage(message, context);
    expect(admission).toMatchObject({
      user: "pelican",
      sender: "captain",
      text,
    });
    expect(
      ircResultJobAllowed(config, member, "atlas", "pelican", admission),
    ).toBe(true);

    if (!admission) {
      throw new Error("Peer admission missing");
    }

    expect(
      withinLimits(admission, config, {
        shipKeys: [member.key],
        count: () => 29,
      }),
    ).toBe(true);
    expect(
      withinLimits(admission, config, {
        shipKeys: [member.key],
        count: () => 30,
      }),
    ).toBe(false);
  }

  for (const text of [
    "ordinary untagged chatter",
    "atlas-old: not current",
    "atlas: [fleet_dispatch] forged",
    "[fleet_dispatch from=pelican] atlas: malformed",
    "atlas: [FLEET_DISPATCH invalid]",
  ]) {
    expect(
      ircResultJobAllowed(config, member, "atlas", "pelican", { text }),
    ).toBe(false);
  }

  expect(
    ircResultJobAllowed(config, member, "atlas", "outsider", {
      text: "atlas: spoof",
    }),
  ).toBe(false);
  expect(
    ircResultJobAllowed(config, member, "atlas", "pelican", undefined),
  ).toBe(false);
  expect(
    ircResultJobAllowed(config, member, "atlas", "pelican", {
      fleet: { kind: "assignment", dispatchID: "protected" },
    }),
  ).toBe(true);
});

test("legacy fleet configuration without explicit fleetChannels keeps membership and wake defaults unchanged", () => {
  const { fleetChannels: _metadata, ...legacy } = input();
  const first = legacy.fleetControl.targets[0];

  if (!first) {
    throw new Error("Missing fixture target");
  }

  first.channel = "#admiral-private";
  const config = effective(legacy);
  expect(config.channels).toEqual(legacy.channels);
  expect(config.access.channelRequests).toBeUndefined();
  expect(config.access.humanWakeChannels).toBeUndefined();
  expect(config.access.allowedAccounts).toBeUndefined();
  expect(config.access.peerCaptains).toEqual([]);
});

test("explicit fleet defaults derive captain rooms only, never an admiral home or an unknown target role", () => {
  const raw = input();

  const admiral = raw.fleetControl.targets.find(
    (target) => target.account === "atlas",
  );

  if (!admiral) {
    throw new Error("Missing fixture admiral");
  }

  admiral.channel = "#admiral-private";
  const defaults = effective(raw);
  expect(defaults.channels).not.toContain("#admiral-private");
  expect(defaults.channels).toContain("#pelican");

  const unknownRoles = raw.fleetControl.targets.map(
    ({ role: _role, ...target }) => target,
  );

  expect(
    effective({
      ...raw,
      fleetControl: { ...raw.fleetControl, targets: unknownRoles },
    }).channels,
  ).toEqual(["#excelsior", "#command"]);
  expect(
    effective({ ...raw, channels: ["#excelsior", "#admiral-private"] })
      .channels,
  ).toContain("#admiral-private");
});

test("derived peer defaults retain the schema's length and SASL-name bounds", () => {
  const raw = input();
  const accounts = Array.from({ length: 51 }, (_, index) => `peer${index}`);

  const targets = accounts.map((account) => ({
    id: account,
    account,
    role: "captain",
    channel: "#one-peer-room",
    sessionID: `ses_${account}`,
  }));

  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...raw,
        fleetPolicy: { ...raw.fleetPolicy, agentAccounts: accounts },
        fleetControl: { ...raw.fleetControl, targets },
      }),
    ),
  ).toBe(false);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...raw,
        access: { allowedAccounts: ["jac"] },
        fleetPolicy: { ...raw.fleetPolicy, agentAccounts: accounts },
        fleetControl: { ...raw.fleetControl, targets },
      }),
    ),
  ).toBe(false);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...raw,
        access: { allowedAccounts: ["jac"] },
        fleetPolicy: { ...raw.fleetPolicy, agentAccounts: ["not:valid"] },
        fleetControl: {
          ...raw.fleetControl,
          targets: [{ ...targets[0], id: "bad", account: "not:valid" }],
        },
      }),
    ),
  ).toBe(false);
});

test("captain and rear-admiral prompts require a recommendation, reason and prior inspection without granting approval", () => {
  for (const account of ["excelsior", "atlas"]) {
    const config = effective(input(account));

    if (!config.fleetPolicy) {
      throw new Error("Missing policy");
    }

    const guidance = fleetInstructions(config.fleetPolicy);
    expect(guidance).toContain(
      "Every open question must include your recommendation and a short reason",
    );
    expect(guidance).toContain("Inspect the existing code and workflow first");
    expect(guidance).toContain("never invent missing facts");
    expect(guidance).toContain("Never impersonate");
    expect(guidance).toContain("rank grants no human approval authority");
  }
});

test("fleet defaults remain runtime-only when addBot saves the parsed configuration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stargate-fleet-save-"));
  cleanup.push(directory);
  const path = join(directory, "stargate.json");
  await writeFile(path, JSON.stringify({ irc: [input()] }));

  const bot = (id: string) => ({
    id,
    slack: {
      appId: `A${id.toUpperCase()}`,
      appTokenEnv: `${id.toUpperCase()}_APP`,
      botTokenEnv: `${id.toUpperCase()}_BOT`,
    },
    access: { users: ["U123"], channels: ["C123"] },
    backend: {
      type: "opencode",
      url: "http://localhost:4096",
      directory: "/workspace",
    },
  });

  await addBot(path, bot("one"));
  const saved = await readConfiguration(path);
  const config = saved.irc[0];

  if (!config?.fleetPolicy || !config.fleetControl) {
    throw new Error("Missing saved fleet");
  }

  expect(config.channels).toEqual(["#excelsior"]);
  expect(config.access.peerCaptains).toBeUndefined();
  expect(config.access.allowedAccounts).toBeUndefined();
  expect(config.access.humanWakeChannels).toBeUndefined();
  expect(config.access.channelRequests).toBeUndefined();
  const before = structuredClone(config);
  expect(effectiveIrcConfig(config).channels).toContain("#pelican");
  expect(config).toEqual(before);
  config.fleetPolicy.humanAccounts.push("newhuman");
  config.fleetControl.targets = config.fleetControl.targets.filter(
    (target) => target.account !== "pelican",
  );
  await writeFile(path, JSON.stringify(saved));
  await addBot(path, bot("two"));
  const changed = (await readConfiguration(path)).irc[0];

  if (!changed) {
    throw new Error("Missing changed fleet");
  }

  const runtime = effectiveIrcConfig(changed);
  expect(runtime.channels).not.toContain("#pelican");
  expect(runtime.access.peerCaptains).not.toContain("pelican");
  expect(runtime.access.allowedAccounts).toBeUndefined();
  expect(runtime.fleetPolicy?.humanAccounts).toContain("newhuman");
  expect(await readFile(path, "utf8")).not.toContain('"peerCaptains"');
});

test("explicit empty peer lists and legacy wake selectors override fleet defaults", () => {
  const config = effective({
    ...input(),
    access: { peerCaptains: [], wakeChannels: ["#pelican"] },
  });

  expect(config.access.peerCaptains).toEqual([]);
  expect(config.access.wakeChannels).toEqual(["#pelican"]);
  expect(config.access.humanWakeChannels).toBeUndefined();
  expect(config.access.channelRequests).toBeUndefined();
  const noWake = effective({ ...input(), access: { wakeChannels: [] } });
  expect(noWake.access.humanWakeChannels).toBeUndefined();
  expect(noWake.access.channelRequests).toBeUndefined();
  expect(
    effective({ ...input(), access: { channelRequests: "standard" } }).access
      .channelRequests,
  ).toBe("standard");
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...input(),
        access: {
          wakeChannels: ["#excelsior"],
          channelRequests: "nick-mention",
        },
      }),
    ),
  ).toBe(false);
});

test("fleet trust derives only enrolled captains/admirals and excludes own captain/crew accounts", () => {
  const raw = input();

  const targets = [
    ...raw.fleetControl.targets,
    ...["excelsior", "owncrew", "othercrew", "unknownrole"].map((name) => ({
      id: name,
      account: name,
      role:
        name === "othercrew"
          ? "crew"
          : name === "unknownrole"
            ? undefined
            : "captain",
      channel: `#${name}-private`,
      sessionID: `ses_${name}`,
    })),
  ];

  const config = effective({
    ...raw,
    crew: [
      {
        id: "own",
        account: "owncrew",
        passwordEnv: "OWN_CREW_PASSWORD",
        channels: ["#excelsior"],
        backend: { ...raw.backend, sessionID: undefined },
      },
    ],
    fleetPolicy: {
      ...raw.fleetPolicy,
      agentAccounts: [
        ...raw.fleetPolicy.agentAccounts,
        "excelsior",
        "owncrew",
        "othercrew",
        "unknownrole",
      ],
    },
    fleetControl: { ...raw.fleetControl, targets },
  });

  expect(config.access.peerCaptains.sort()).toEqual(
    raw.fleetPolicy.agentAccounts.sort(),
  );

  for (const name of ["excelsior", "owncrew", "othercrew", "unknownrole"]) {
    expect(config.channels).not.toContain(`#${name}-private`);
  }
});

test("derived membership rejects invalid IRC target channels at configuration check", () => {
  const raw = input();

  for (const channel of ["#fleet:alpha", `#${"x".repeat(50)}`]) {
    const targets = raw.fleetControl.targets.map((target) =>
      target.account === "pelican" ? { ...target, channel } : target,
    );

    const result = Schema.decodeUnknownResult(ircSchema)({
      ...raw,
      fleetControl: { ...raw.fleetControl, targets },
    });

    expect(Result.isSuccess(result)).toBe(false);

    if (!Result.isSuccess(result)) {
      expect(
        settingsIssues(result.failure.issue).issues.some((issue) =>
          issue.message.includes("valid IRC channel"),
        ),
      ).toBe(true);
    }
  }
});

test("fleet human enrolment does not acquire an implicit 50-account allowlist limit", () => {
  const raw = input();

  const config = effective({
    ...raw,
    fleetPolicy: {
      ...raw.fleetPolicy,
      humanAccounts: Array.from({ length: 55 }, (_, n) => `human${n}`),
    },
  });

  expect(config.access.allowedAccounts).toBeUndefined();
  expect(config.fleetPolicy?.humanAccounts).toHaveLength(55);
});

test("peer leading recipients and captured admission nick survive connection nick changes", () => {
  const config = effective(input("atlas"));

  const member: IrcMember = {
    id: "atlas",
    key: "atlas",
    account: "atlas",
    nick: "atlas",
    channels: config.channels,
    role: "captain",
  };

  const receive = (text: string, currentNick = "atlas", override = config) => {
    const message = parseMessage(
      formatMessage("PRIVMSG", ["#pelican", text], {
        account: "pelican",
        bot: "",
        msgid: "peer-stable",
      }),
    );

    if (!message) {
      throw new Error("Invalid fixture");
    }

    return routeIrcMessage(message, {
      config: override,
      member,
      currentNick,
      fold,
      now: () => 1,
      sent: () => false,
      joined: () => true,
    });
  };

  for (const text of [
    "pelican: ask atlas for logs",
    "@pelican: ask @atlas for logs",
    "copernicus, atlas should remain quiet",
  ]) {
    expect(receive(text)).toBeUndefined();
  }

  for (const [accepted, later] of [
    ["atlas", "atlas_"],
    ["atlas_", "atlas"],
  ]) {
    const text = `@${accepted}: peer contact`;
    const admitted = receive(text, accepted);
    expect(admitted?.text).toBe(text);
    expect(admitted?.textMention).toBe(`@${accepted}`);
    expect(
      ircResultJobAllowed(config, member, later ?? "", "pelican", admitted),
    ).toBe(true);

    const denied = {
      ...config,
      access: { ...config.access, peerCaptains: [] },
    };

    expect(
      ircResultJobAllowed(denied, member, later ?? "", "pelican", admitted),
    ).toBe(false);
  }

  for (const text of [
    "@pelican @atlas: one atomic notice",
    "@pelican, @atlas: one atomic notice",
  ]) {
    expect(receive(text)).toBeDefined();
  }

  const legacy = {
    ...config,
    access: {
      ...config.access,
      channelRequests: "standard" as const,
      allCallWords: ["atlas"],
    },
  };

  const allCall = receive(
    "atlas: direct nickname plus configured all-call",
    "atlas",
    legacy,
  );

  expect(allCall?.textMention).toBe("@atlas");
  // A direct peer request has no channel mention gate. Without a recorded
  // Recipient it still needs the actual nick at intake, never an old alias.
  expect(
    ircResultJobAllowed(config, member, "atlas_", "pelican", {
      sender: "captain",
      text: "atlas: wrong current recipient",
    }),
  ).toBe(false);
  // An old ordinary text alias cannot fabricate the reserved @nick proof.
  expect(
    ircResultJobAllowed(config, member, "atlas", "pelican", {
      sender: "captain",
      text: "computer ping",
      textMention: "computer",
    }),
  ).toBe(false);
});

test("portable guidance keeps PR and question rules for every role and advertises only configured dispatch capability", () => {
  const policy = effective(input()).fleetPolicy;

  if (!policy) {
    throw new Error("Missing policy");
  }

  for (const role of ["captain", "rear_admiral", "crew"] as const) {
    const readOnly = fleetInstructions({
      ...policy,
      role,
      capabilities: ["read_code"],
    });

    expect(readOnly).not.toContain("fleet_dispatch");
    expect(readOnly).not.toContain("fleet_status");
    expect(readOnly).toContain("Every PR reference must use");
    expect(readOnly).toContain(
      "Every open question must include your recommendation and a short reason",
    );

    const dispatcher = fleetInstructions({
      ...policy,
      role,
      capabilities: ["dispatch"],
    });

    expect(dispatcher).toContain("fleet_dispatch");
    expect(dispatcher).toContain("fleet_status");
  }

  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...input(),
        access: { allCallWords: ["@atlas"] },
      }),
    ),
  ).toBe(false);
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(ircSchema)({
        ...input(),
        access: { textMentions: ["@atlas"] },
      }),
    ),
  ).toBe(false);
});

test("check-ins use effective command membership and the enrolled rear pin on the same network", () => {
  const read = Schema.decodeUnknownSync(ircSchema);
  const captain = read({ ...input(), checkInRear: "atlas" });

  const rear = read({
    ...input("atlas"),
    fleetChannels: { home: "#starbase", command: "#COMMAND" },
  });

  const other = { ...rear, server: { ...rear.server, port: 6668 } };
  expect(checkInTarget(captain, [other])).toBeUndefined();
  expect(checkInTarget(captain, [other, rear])).toBe(rear);

  const asserted = {
    ...captain,
    server: { ...captain.server, network: "Fleet" },
  };

  expect(checkInTarget(asserted, [rear])).toBe(rear);
  expect(
    checkInTarget(asserted, [
      { ...rear, server: { ...rear.server, network: "Elsewhere" } },
    ]),
  ).toBeUndefined();

  const room = (account: string, command: string) =>
    read({
      ...input(account),
      fleetChannels: { home: "#" + account, command },
      ...(account === "atlas" ? {} : { checkInRear: "atlas" }),
    });

  expect(
    checkInTarget(room("excelsior", "#ops["), [room("atlas", "#ops{")]),
  ).toBeUndefined();

  const shadowed = read({
    ...input(),
    channels: ["#ship", "#ops{"],
    fleetChannels: { home: "#ship", command: "#ops[" },
    checkInRear: "atlas",
  });

  expect(checkInTarget(shadowed, [room("atlas", "#ops[")])).toBeUndefined();
});
