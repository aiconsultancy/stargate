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
import { SlackAdmission } from "../src/transports/slack/admission";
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
