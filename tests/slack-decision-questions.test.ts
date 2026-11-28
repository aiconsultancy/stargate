import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { slackDecisionPanel } from "../src/chat/questions/slack-decision-questions";
import { SlackDecisionRecords } from "../src/chat/questions/slack-decision-store";
import { initializeStoreSchema } from "../src/gateway/store-schema";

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

test("expired and resolved chat cards give way to the decision link", () => {
  const expired = slackDecisionPanel(
    {
      ...card,
      chatExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    },
    new URL("https://example.invalid/decisions/"),
  );

  expect(expired.text).toContain("This decision is still open.");
  expect(expired.blocks).toHaveLength(2);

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
