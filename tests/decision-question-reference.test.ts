import { expect, test } from "bun:test";
import { decisionQuestionReference } from "../src/chat/questions/decision-reference";

test("marks only a decision question announced on the first line", () => {
  expect(
    decisionQuestionReference(
      "Decision requested: D-00042-NAV\nPilot the rollout with one team.",
    ),
  ).toBe("D-00042-NAV");
  expect(decisionQuestionReference("See D-00042-NAV")).toBeUndefined();
  expect(
    decisionQuestionReference("> Decision requested: D-00042-NAV"),
  ).toBeUndefined();
  expect(
    decisionQuestionReference("Decision requested: D-00042-NAV extra"),
  ).toBeUndefined();
});
