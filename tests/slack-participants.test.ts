import { expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import pino from "pino";
import { openSlackParticipant } from "../src/app/chat-participants";
import { openStore } from "../src/app/open-store";
import { botSchema, configSchema } from "../src/config";
import { Gateway } from "../src/gateway/gateway";
import {
  SlackAdmission,
  slackProjectChatIsReserved,
} from "../src/transports/slack/admission";
import { controlInteractions } from "../src/transports/slack/interactions";
import { handleSlackRequest } from "../src/transports/slack/slack";
import {
  isDecisionParticipant,
  participantDelivery,
  participantRegistration,
} from "../src/transports/slack/participants";
import { bot, event, identity } from "./fixtures";

const participants = {
  users: ["U456"],
  channels: ["C123"],
  backend: { url: "http://localhost:4097", directory: "/participant" },
};

const decodeBot = Schema.decodeUnknownSync(botSchema);

test("an unavailable project policy returns a fixed Slack reply and retired controls stay isolated", async () => {
  const channel = "D123";

  const operator = decodeBot({
    ...bot(),
    projectChatAccess: {
      baseUrl: "https://policy.example.test/project-chat",
      signingKeyPath: "/missing-test-project-signing-key.pem",
      tokenEnv: "TEST_UNUSED_PROJECT_CHAT_BEARER",
      routes: [
        {
          conversation: channel,
          id: crypto.randomUUID(),
          generation: crypto.randomUUID(),
        },
      ],
    },
  });

  operator.access.channels = [channel];
  const store = openStore(":memory:");
  const log = pino({ enabled: false });

  const post = mock(
    async (_channel: string, _thread: string, _text: string) => {},
  );

  const backend = {
    async createSession() {
      return "session";
    },
    async prompt() {
      throw new Error("Project chat must not prompt the model");
    },
    async close() {},
  };

  const gateway = new Gateway(
    operator,
    identity,
    store,
    backend,
    {
      post,
      async userInfo(id) {
        return { ok: true, user: { id, is_bot: false, deleted: false } };
      },
    },
    log,
  );

  const admission = new SlackAdmission(gateway.slackIntake());
  const sample = event("project status", "123.000");

  const body = {
    ...sample,
    event: { ...sample.event, type: "message", channel, channel_type: "im" },
  };

  const ack = mock(async () => {});

  try {
    await handleSlackRequest(
      { type: "events_api", body, ack },
      admission.handler(() => true),
      log,
    );
    expect(ack).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]).toContain(
      "Project chat is unavailable right now. Please try again.",
    );
    expect(store.ready(gateway.slackIntake().key, Date.now(), 10)).toEqual([]);

    delete operator.projectChatAccess;

    const ordinary = {
      command: mock(async () => {}),
      interactive: mock(async () => {}),
    };

    const controls = controlInteractions(
      ordinary,
      ordinary,
      () => false,
      undefined,
      undefined,
      slackProjectChatIsReserved(store, operator, identity.team),
    );

    await controls.command({ command: "/cron", channel_id: channel }, ack);
    await controls.interactive({ channel: { id: channel } }, ack);
    expect(ordinary.command).not.toHaveBeenCalled();
    expect(ordinary.interactive).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledTimes(3);
  } finally {
    store.close();
  }
});

test("the participant gateway reads the maintenance hold without registering a crew relay", async () => {
  const store = openStore(":memory:");
  const dataDirectory = await mkdtemp(join(tmpdir(), "stargate-participant-"));
  const attach = mock(() => {});
  const checkedHold = Promise.withResolvers<void>();
  const stop = new AbortController();

  try {
    const open = openSlackParticipant({
      bot: decodeBot({ ...bot(), participants }),
      identity,
      store,
      dataDirectory,
      slack: { async post() {} },
      botLog: pino({ enabled: false }),
      createBackend: async () => ({
        async createSession() {
          return "session";
        },
        async prompt() {
          return "reply";
        },
        async close() {},
      }),
      drain: {
        held: () => {
          checkedHold.resolve();

          return true;
        },
        tick() {},
        attach,
      },
    });

    const check = Effect.gen(function* () {
      const gateway = yield* open;

      if (!gateway) {
        throw new Error("Missing participant gateway");
      }

      yield* Effect.promise(async () => {
        const work = gateway.work(stop.signal);

        try {
          await Promise.race([
            checkedHold.promise,
            Bun.sleep(2000).then(() => {
              throw new Error(
                "The participant worker did not check the maintenance hold",
              );
            }),
          ]);
        } finally {
          stop.abort();
          await work;
        }
      });
    });

    await Effect.runPromise(Effect.scoped(check));
    expect(attach).not.toHaveBeenCalled();
  } finally {
    stop.abort();
    store.close();
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

test("participant permissions exclude operator accounts and engines", () => {
  const operator = bot();

  expect(participantRegistration(operator)).toBeUndefined();
  expect(() =>
    decodeBot({
      ...operator,
      participants: { ...participants, users: ["U123"] },
    }),
  ).toThrow();
  expect(() =>
    decodeBot({ ...operator, participants: { ...participants, users: ["*"] } }),
  ).toThrow();
  expect(() =>
    decodeBot({
      ...operator,
      access: { ...operator.access, users: ["*"] },
      participants,
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(configSchema)({
      bots: [
        { ...operator, participants },
        {
          ...bot("other"),
          backend: { type: "opencode", ...participants.backend },
        },
      ],
    }),
  ).toThrow("Participant engines cannot be used by operator registrations");
});

test("issue intake is the only permission a participant can receive", () => {
  const approval = decodeBot({ ...bot(), participants });

  const intake = decodeBot({
    ...bot(),
    participants: { ...participants, issueIntake: true },
  });

  expect(isDecisionParticipant(approval, "U456", "C123")).toBe(true);
  expect(isDecisionParticipant(approval, "U123", "C123")).toBe(false);
  expect(isDecisionParticipant(approval, "U456", "D123")).toBe(false);
  expect(participantRegistration(approval)?.backend).toMatchObject({
    enforcePermissions: true,
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
  });
  expect(participantRegistration(intake)?.backend).toMatchObject({
    enforcePermissions: true,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      {
        action: "issue_intake_submit_for_review",
        resource: "*",
        effect: "allow",
      },
    ],
  });
});

test("participant messages use their own queue, including replies in operator threads", async () => {
  const operator = decodeBot({ ...bot(), participants });
  const participant = participantRegistration(operator);

  if (!participant) {
    throw new Error("Missing participant fixture");
  }

  const store = openStore(":memory:");

  const backend = {
    async createSession() {
      return "session";
    },
    async prompt() {
      return "reply";
    },
    async close() {},
  };

  const slack = { async post() {} };
  const log = pino({ enabled: false });
  const primary = new Gateway(operator, identity, store, backend, slack, log);

  const limited = new Gateway(
    participant,
    identity,
    store,
    backend,
    participantDelivery(slack),
    log,
  );

  const admission = new SlackAdmission(
    primary.slackIntake(),
    limited.slackIntake(),
  );

  const operatorMention = event("<@UBOT> Discuss the design", "1.000");
  const mention = event("<@UBOT> How about a shorter form?", "2.000");

  const fromParticipant = {
    ...mention,
    event: { ...mention.event, user: "U456", files: [{ id: "F123" }] },
  };

  const reply = (ts: string, thread: string) => ({
    ...event("", ts),
    event: {
      type: "message",
      user: "U456",
      channel: "C123",
      text: "Could we move this field?",
      ts,
      thread_ts: thread,
    },
  });

  try {
    expect(await admission.receive(operatorMention)).toBe(true);
    expect(await admission.receive(fromParticipant)).toBe(true);
    expect(
      await admission.receive({
        ...fromParticipant,
        event: { ...fromParticipant.event, ts: "7.000", text: "<@UBOT>" },
      }),
    ).toBe(false);
    expect(await admission.receive(reply("3.000", "1.000"))).toBe(true);
    expect(await admission.receive(reply("4.000", "2.000"))).toBe(true);
    expect(await admission.receive(reply("5.000", "0.000"))).toBe(false);
    expect(
      await admission.receive({ ...fromParticipant, team_id: "TOTHER" }),
    ).toBe(false);
    expect(
      await admission.receive({
        ...fromParticipant,
        event: { ...fromParticipant.event, channel: "COTHER" },
      }),
    ).toBe(false);
    expect(
      await admission.receive({
        ...fromParticipant,
        event: {
          ...fromParticipant.event,
          ts: "6.000",
          text: "<@UBOT> /config",
        },
      }),
    ).toBe(false);

    expect(
      store
        .ready(primary.key, Number.MAX_SAFE_INTEGER, 10)
        .map((job) => job.user),
    ).toEqual(["U123"]);
    const jobs = store.ready(limited.key, Number.MAX_SAFE_INTEGER, 10);
    expect(jobs.map((job) => job.user)).toEqual(["U456", "U456"]);
    expect(jobs.map((job) => job.thread)).toEqual(["2.000", "1.000"]);
    expect(jobs[0]).toMatchObject({
      input_files: null,
      text: "How about a shorter form?",
    });
  } finally {
    store.close();
  }
});
