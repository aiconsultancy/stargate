import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import pino from "pino";
import { openStore } from "../src/app/open-store";
import type { AgentBackend } from "../src/backends/backend";
import {
  SlackDecisionQuestions,
  slackDecisionPanel,
} from "../src/chat/questions/slack-decision-questions";
import { SlackDecisionRecords } from "../src/chat/questions/slack-decision-store";
import type { TransportDelivery } from "../src/gateway/ports";
import { initializeStoreSchema } from "../src/gateway/store-schema";
import { prepareSlackReply } from "../src/shared/slack-format";
import { bot, event, identity } from "./fixtures";
import { SlackGateway } from "./slack-gateway-fixture";

const card = {
  identifier: "D-00042-NAV",
  title: "Where should we run the trial?",
  why: "A pilot has a simple rollback.",
  status: "proposed" as const,
  version: 3,
  chatExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  selectedOptionId: null,
  choices: {
    recommendedOptionId: "pilot",
    options: [
      { id: "pilot", label: "Use the pilot site" },
      { id: "all", label: "Use all sites" },
    ],
  },
};

test("Slack sends required-note choices to Decisions", () => {
  const panel = slackDecisionPanel({
    ...card,
    choices: {
      ...card.choices,
      options: [
        { id: "pilot", label: "Use the pilot site", notes: "required" },
        { id: "all", label: "Use all sites", notes: "optional" },
      ],
    },
  });

  const rendered = JSON.stringify(panel);
  expect(rendered).toContain("Answer in Decisions with notes");
  expect(rendered).not.toContain("stargate_decision_answer_choice_pilot");
  expect(rendered).toContain("stargate_decision_answer_choice_all");
});

test("Slack audits only a confirmed decision response", async () => {
  using db = new Database(":memory:", { strict: true });
  initializeStoreSchema(db);
  const records = new SlackDecisionRecords(db);
  const audited: string[][] = [];
  const updatedPanels: string[] = [];

  const questions = SlackDecisionQuestions.create(
    records,
    async (_channel, _message, panel) => {
      updatedPanels.push(panel.text);

      return true;
    },
    "fixture",
    { team: "TTEAM", user: "UBOT" },
    {
      allowed: () => true,
      auditDecision: (decision, status) => {
        audited.push([decision, status]);
      },
    },
    {
      STARGATE_SLACK_DECISION_API: "https://api.example.invalid",
      STARGATE_SLACK_DECISION_RELAY_TOKEN: "fixture".repeat(5),
    },
  );

  if (!questions) {
    throw new Error("Missing test decision route");
  }

  const click = {
    type: "block_actions",
    api_app_id: "AAPP",
    team: { id: "TTEAM" },
    user: { id: "UREVIEWER" },
    channel: { id: "CCHAT" },
    container: { type: "message", channel_id: "CCHAT", message_ts: "2.000000" },
    message: { user: "UBOT", ts: "2.000000" },
    actions: [
      {
        type: "button",
        action_id: "stargate_decision_answer_choice_pilot",
        value: "3:choose:pilot",
      },
    ],
  };

  const relay = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(
      Response.json({
        ...card,
        choices: {
          ...card.choices,
          options: [
            { id: "pilot", label: "Use the pilot site", notes: "required" },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(Response.json(card))
    .mockResolvedValueOnce(
      Response.json({ ...card, version: 4, status: "rejected" }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...card,
        version: 4,
        status: "accepted",
        selectedOptionId: "pilot",
      }),
    );

  const ack = () => Promise.resolve();

  const post = () => {
    questions.posted(
      { channel: "CCHAT", thread: "1.000000", user: "UREVIEWER" },
      "2.000000",
      card,
      "",
    );
  };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      post();
      await questions.interactive(click, ack, "AAPP", () => true);
      expect(audited).toEqual([]);
    }

    post();
    await questions.interactive(click, ack, "AAPP", () => true);
    expect(audited).toEqual([["D-00042-NAV", "accepted"]]);
    await questions.interactive(click, ack, "AAPP", () => true);
    expect(audited).toHaveLength(1);
    expect(relay).toHaveBeenCalledTimes(5);
    expect(updatedPanels[0]).toContain("Answer in Decisions with notes");

    let active = true;
    const delivered = updatedPanels.length;
    relay.mockResolvedValueOnce(new Response(null, { status: 409 }));
    relay.mockImplementationOnce(
      Object.assign(
        async () => {
          active = false;

          return Response.json(card);
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    post();
    await questions.interactive(click, ack, "AAPP", () => active);
    expect(updatedPanels).toHaveLength(delivered);
  } finally {
    relay.mockRestore();
  }
});

test("Slack shows the recommendation, a named alternative and Reject", () => {
  const panel = slackDecisionPanel(card);
  expect(panel.text).toContain("1. Use the pilot site · Recommended");
  const actions = panel.blocks.find((block) => block.type === "actions");
  expect(
    actions?.elements.map((button) =>
      "value" in button ? button.value : null,
    ),
  ).toEqual(["3:choose:pilot", "3:choose:all", "3:reject"]);
  expect(
    new Set(actions?.elements.map(({ action_id }) => action_id)).size,
  ).toBe(3);
});

test("shared Slack decision cards use the participant's approver identity", async () => {
  const identifier = "018f4e3a-501f-7210-8080-080800000042";
  const decision = { ...card, identifier };
  using db = new Database(":memory:", { strict: true });
  initializeStoreSchema(db);
  const updates: string[] = [];

  const questions = SlackDecisionQuestions.create(
    new SlackDecisionRecords(db),
    async (_channel, _message, panel) => {
      updates.push(panel.text);
    },
    "fixture",
    { team: "TTEAM", user: "UBOT" },
    {
      allowed: ({ user }) => user === "UOPERATOR",
      participant: ({ user, channel }) =>
        user === "UPARTICIPANT" && channel === "CCHAT",
    },
    {
      STARGATE_SLACK_DECISION_API: "https://api.example.invalid",
      STARGATE_SLACK_DECISION_RELAY_TOKEN: "fixture".repeat(5),
    },
  );

  if (!questions) {
    throw new Error("Missing test decision route");
  }

  questions.posted(
    { channel: "CCHAT", thread: "1.000000", user: "UOPERATOR" },
    "2.000000",
    decision,
    "",
  );

  const click = {
    type: "block_actions",
    api_app_id: "AAPP",
    team: { id: "TTEAM" },
    user: { id: "UPARTICIPANT" },
    channel: { id: "CCHAT" },
    container: { type: "message", channel_id: "CCHAT", message_ts: "2.000000" },
    message: { user: "UBOT", ts: "2.000000" },
    actions: [
      {
        type: "button",
        action_id: "stargate_decision_answer_choice_pilot",
        value: "3:choose:pilot",
      },
    ],
  };

  const relay = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(decision))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({
        ...decision,
        version: 4,
        status: "accepted",
        selectedOptionId: "pilot",
      }),
    );

  const send = (payload: unknown) =>
    questions.interactive(
      payload,
      () => Promise.resolve(),
      "AAPP",
      () => true,
    );

  try {
    const prepared = await questions.prepare(
      { channel: "CCHAT", thread: "1.000000", user: "UOPERATOR" },
      `Decision requested: ${identifier}\nChoose a trial site.`,
      AbortSignal.timeout(1000),
    );

    expect(prepared?.card.identifier).toBe(identifier);
    expect(relay.mock.calls[0]?.[0]).toHaveProperty(
      "pathname",
      `/api/v1/integrations/slack/decision-questions/${identifier}`,
    );
    relay.mockClear();
    await send({ ...click, user: { id: "UOTHER" } });
    await send({ ...click, team: { id: "TOTHER" } });
    expect(relay).not.toHaveBeenCalled();
    await send(click);
    expect(updates).toEqual([]);
    await send(click);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toContain("Accepted");
    expect(relay).toHaveBeenCalledTimes(2);

    for (const [, request] of relay.mock.calls) {
      expect(request?.body).toContain('"user":"UPARTICIPANT"');
    }
  } finally {
    relay.mockRestore();
  }
});

test("expired and resolved chat cards give way to the decision link", () => {
  const expired = slackDecisionPanel(
    {
      ...card,
      chatExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    },
    new URL("https://example.invalid/decisions/"),
    "Please send feedback tomorrow.",
  );

  expect(expired.text).toContain("This decision is still open.");
  expect(expired.blocks).toHaveLength(3);
  expect(expired.text).toContain("Please send feedback tomorrow.");

  const accepted = slackDecisionPanel({
    ...card,
    status: "accepted",
    selectedOptionId: "all",
  });

  expect(accepted.text).toContain("Accepted · Use all sites");
  expect(accepted.blocks).toHaveLength(1);
});

test("Slack cards keep their confirmed message and deadline across record reloads", () => {
  using db = new Database(":memory:", { strict: true });
  initializeStoreSchema(db);
  const original = new SlackDecisionRecords(db);

  const message = {
    botKey: "test",
    channel: "CTEST",
    thread: "1.000000",
    message: "2.000000",
    user: "UREVIEWER",
    decision: "D-00042-NAV",
    messageText: "Please send feedback tomorrow.",
    version: 3,
    checkAfter: 400,
  };

  original.save(message);
  const reloaded = new SlackDecisionRecords(db);
  expect(reloaded.due("test", 399)).toEqual([]);
  expect(reloaded.due("other", 400)).toEqual([]);
  expect(reloaded.find("test", "CTEST", "2.000000")).toEqual(message);
  expect(reloaded.due("test", 400)).toEqual([message]);
  reloaded.forget(message);
  expect(original.due("test", 400)).toEqual([]);
});

test.each(["prompt", "settled", "pending"] as const)(
  "an admitted Slack mention preserves decision ownership in a %s reply",
  async (history) => {
    const endpoint = "STARGATE_SLACK_DECISION_API";
    const credential = "STARGATE_SLACK_DECISION_RELAY_TOKEN";
    const previousEndpoint = process.env[endpoint];
    const previousCredential = process.env[credential];
    process.env[endpoint] = "https://api.example.invalid";
    process.env[credential] = "fixture".repeat(5);

    const relay = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(card),
    );

    const store = openStore(":memory:");
    const config = bot();

    const announcement =
      "Decision requested: D-00042-NAV\nPlease send feedback tomorrow. [Guide](https://example.invalid/guide)";

    const backend: AgentBackend = {
      ...(history === "prompt"
        ? {}
        : {
            async transcript() {
              return {
                cursor: "reply",
                entries: [{ id: "reply", text: announcement, created: 1 }],
                ...(history === "pending" && { pending: true as const }),
              };
            },
          }),
      async createSession() {
        return "fixture-session";
      },
      async prompt() {
        return announcement + "\n";
      },
      async close() {},
    };

    const posts: unknown[] = [];

    const slack: TransportDelivery = {
      prepareReply: prepareSlackReply,
      async post(_channel, _thread, _text, _stop, _unit, content) {
        posts.push(content);

        return "2.000000";
      },
      async update() {
        return true;
      },
    };

    const gateway = new SlackGateway(
      config,
      identity,
      store,
      backend,
      slack,
      pino({ enabled: false }),
      undefined,
      undefined,
      undefined,
      () => ({
        mode: "normal",
        channel: { state: "absent", mute_until: null },
        thread: { state: "absent", mute_until: null },
      }),
    );

    try {
      expect(
        await gateway.receive(event("<@UBOT> ask for a decision", "1.000000")),
      ).toBe(true);
      const job = store.ready(gateway.key, Date.now(), 1)[0];

      if (!job) {
        throw new Error("Missing admitted Slack request");
      }

      expect(job.notification?.wake).toBe("direct");
      await gateway.process(job, AbortSignal.timeout(3000));

      if (history === "pending") {
        expect(relay).not.toHaveBeenCalled();
        expect(posts).toHaveLength(1);
        expect(JSON.stringify(posts[0])).toContain(
          "https://example.invalid/guide",
        );

        return;
      }

      expect(relay).toHaveBeenCalledTimes(1);
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({
        text: expect.stringContaining("Please send feedback tomorrow."),
        blocks: expect.arrayContaining([
          expect.objectContaining({ type: "actions" }),
        ]),
      });
      expect(
        store.slackDecisions.find(gateway.key, "C123", "2.000000"),
      ).toMatchObject({
        user: "U123",
        decision: "D-00042-NAV",
      });
    } finally {
      await gateway.close();
      store.close();
      relay.mockRestore();

      for (const [key, value] of [
        [endpoint, previousEndpoint],
        [credential, previousCredential],
      ] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  },
);
