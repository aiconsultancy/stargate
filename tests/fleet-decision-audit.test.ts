import { expect, test } from "bun:test";
import { FleetDecisionAudit } from "../src/app/decision-audit";
import type { IrcAudit } from "../src/transports/irc/audit";

const session = {
  backend: {
    type: "opencode",
    url: "http://localhost:4096",
    sessionID: "ses_a",
  },
} as const;

test("routes startup and live receipts only to a unique matching audit", () => {
  const receipts: Parameters<IrcAudit["recordDecision"]>[] = [];

  const writer = {
    recordDecision(...receipt: Parameters<IrcAudit["recordDecision"]>) {
      receipts.push(receipt);
    },
  };

  const same = { ship: { routingConfig: session, audit: writer } };

  const other = {
    ship: {
      routingConfig: { backend: { ...session.backend, sessionID: "ses_b" } },
      audit: writer,
    },
  };

  const disabled = { ship: { routingConfig: session, audit: undefined } };

  const audit = new FleetDecisionAudit(
    () => true,
    () => {},
  );

  const record = audit.for("Slack", session);

  record("D-00001-DEMO", "accepted");
  expect(receipts).toEqual([]);

  const ships = new Map<string, typeof same | typeof other | typeof disabled>([
    ["same", same],
    ["other", other],
    ["disabled", disabled],
  ]);

  audit.attach(ships);
  expect(receipts).toEqual([["Slack", "D-00001-DEMO", "accepted"]]);

  ships.set("ambiguous", same);
  record("D-00002-DEMO", "rejected");
  ships.delete("ambiguous");
  ships.delete("same");
  record("D-00003-DEMO", "rejected");
  expect(receipts).toHaveLength(1);
});
