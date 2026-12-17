import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  DecisionRelayError,
  DispatchApiError,
} from "../src/coordination/fleet/dispatch/api";
import type { AgentDispatcher } from "../src/coordination/fleet/dispatch/dispatcher";
import { DispatchLedger } from "../src/coordination/fleet/dispatch/ledger";
import {
  answer,
  CAPTAIN_A,
  CAPTAIN_B,
  CAPTAIN_C,
  CREW_A,
  capturedLog,
  Clock,
  FakeApi,
  type Fixture,
  FLEET,
  fixture,
  HOUR,
  HUMAN,
  MINUTE,
  OTHER_FLEET,
  OUTSIDE,
  PROJECT,
  REAR_ADMIRAL,
  removeDirectories,
  signal,
  tempDirectory,
} from "./agent-dispatch-fixture";

afterEach(removeDirectories);

test("issue dispatch and decision outcomes use separate connections and the same admiral identity", async () => {
  const relay = new FakeApi(new Clock());
  const { log, lines } = capturedLog();

  const f = await fixture({
    decisionOutcomeDms: true,
    decisionApi: relay,
    log,
  });

  const id = "00000000-0000-4000-8000-000000000018";
  relay.pendingOutcomes.set(id, {
    id,
    recordedByUserId: CAPTAIN_A,
    identifier: "D-00042-NAV",
    status: "accepted",
  });
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });

  const missingSocket = "The decision relay socket is missing or unsafe";
  spyOn(relay, "me").mockRejectedValueOnce(
    new DecisionRelayError(missingSocket),
  );
  await f.dispatcher.step(signal);
  expect(lines.join("\n")).toContain(missingSocket);
  expect(f.ledger.tracked("i1")?.offer).toBeDefined();

  const identity = relay.identity;
  relay.identity = { ...identity, userId: CAPTAIN_B };

  await f.dispatcher.step(signal);
  expect(relay.calls).not.toContain(`decision outcomes ${FLEET}`);
  expect(f.chat.decisionDms).toEqual([]);
  expect(lines.join("\n")).toContain(
    "The decision relay identity does not match the confirmed rear admiral",
  );

  relay.identity = identity;
  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms).toEqual([
    {
      account: "example-captain-a",
      identifier: "D-00042-NAV",
      status: "accepted",
    },
  ]);
  expect(f.api.calls).not.toContain(`decision outcomes ${FLEET}`);
  expect(f.api.acknowledgedOutcomes).toEqual([]);
  expect(relay.acknowledgedOutcomes).toEqual([id]);
});

test("decision outcomes wait for the recording captain and retry a receipt after restart", async () => {
  const f = await fixture({ decisionOutcomeDms: true });
  const id = "00000000-0000-4000-8000-000000000009";
  const account = "example-captain-a";
  f.api.pendingOutcomes.set(id, {
    id,
    recordedByUserId: CAPTAIN_A,
    identifier: "D-00042-NAV",
    status: "accepted",
  });

  f.chat.offline.add(account);
  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms).toEqual([]);
  expect(f.api.acknowledgedOutcomes).toEqual([]);

  f.chat.offline.delete(account);
  f.api.failOutcomeAcknowledgementFor = id;

  const anotherId = "00000000-0000-4000-8000-000000000010";
  f.api.pendingOutcomes.set(anotherId, {
    id: anotherId,
    recordedByUserId: CAPTAIN_B,
    identifier: "D-00043-NAV",
    status: "rejected",
  });

  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms).toEqual([
    { account, identifier: "D-00042-NAV", status: "accepted" },
    {
      account: "example-captain-b",
      identifier: "D-00043-NAV",
      status: "rejected",
    },
  ]);
  expect(f.api.acknowledgedOutcomes).toEqual([anotherId]);
  expect(f.ledger.decisionOutcomeSent(id)).toBe(true);

  f.ledger.close();
  const ledger = new DispatchLedger(f.path);

  try {
    delete f.api.failOutcomeAcknowledgementFor;
    f.chat.offline.add(account);
    await f.open(ledger).step(signal);
    expect(f.chat.decisionDms).toHaveLength(2);
    expect(f.api.acknowledgedOutcomes).toEqual([anotherId, id]);
    expect(ledger.decisionOutcomeSent(id)).toBe(false);
  } finally {
    ledger.close();
  }
});

test("a superseded decision receipt lets the poll continue and the next poll deliver the newer answer", async () => {
  const { log, lines } = capturedLog();
  const f = await fixture({ decisionOutcomeDms: true, http: true, log });
  f.http.pageSize = 2;

  const id = "00000000-0000-4000-8000-000000000009";
  const otherId = "00000000-0000-4000-8000-000000000010";
  const laterId = "00000000-0000-4000-8000-000000000011";

  const outcome = {
    id,
    identifier: "D-00042-PRJ",
    recordedByUserId: CAPTAIN_A,
    status: "accepted",
    version: 2,
  } as const;

  f.api.pendingOutcomes.set(id, outcome);
  f.api.pendingOutcomes.set(otherId, {
    id: otherId,
    identifier: "D-00043-PRJ",
    recordedByUserId: CAPTAIN_B,
    status: "accepted",
  });
  f.api.pendingOutcomes.set(laterId, {
    id: laterId,
    identifier: "D-00044-PRJ",
    recordedByUserId: CAPTAIN_B,
    status: "rejected",
  });

  const newer = { ...outcome, status: "rejected", version: 3 } as const;
  const acknowledge = f.api.acknowledgeDecisionOutcome.bind(f.api);
  spyOn(f.api, "acknowledgeDecisionOutcome").mockImplementationOnce(
    (...args) => {
      f.api.pendingOutcomes.set(id, newer);

      return acknowledge(...args);
    },
  );

  const feed = `/api/v1/fleets/${FLEET}/decision-outcomes`;

  const receipts = () =>
    f.http.requests
      .filter(({ method, path }) => method === "POST" && path.startsWith(feed))
      .map(({ path }) => path);

  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms.map(({ status }) => status)).toEqual([
    "accepted",
    "accepted",
  ]);
  expect(f.api.acknowledgedOutcomes).toEqual([otherId]);
  expect(f.api.pendingOutcomes.get(id)).toEqual(newer);
  expect(f.ledger.decisionOutcomeSent(id, 2)).toBe(false);
  expect(receipts()).toEqual([
    `${feed}/${id}/delivered?version=2`,
    `${feed}/${otherId}/delivered`,
  ]);
  expect(lines.join("\n")).not.toContain(
    "Agent dispatch will retry a decision outcome",
  );

  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms[2]).toEqual({
    account: "example-captain-a",
    identifier: outcome.identifier,
    status: "rejected",
  });
  expect(f.api.acknowledgedOutcomes).toEqual([otherId, id, laterId]);
  expect(receipts().slice(2)).toEqual([
    `${feed}/${id}/delivered?version=3`,
    `${feed}/${laterId}/delivered`,
  ]);
});

test("a failed receipt for version 2 does not suppress delivery of version 3", async () => {
  const f = await fixture({ decisionOutcomeDms: true, http: true });
  const id = "00000000-0000-4000-8000-000000000009";
  const receiptPath = `/api/v1/fleets/${FLEET}/decision-outcomes/${id}/delivered`;

  const outcome = {
    id,
    identifier: "D-00042-PRJ",
    recordedByUserId: CAPTAIN_A,
    status: "accepted",
    version: 2,
  } as const;

  f.api.pendingOutcomes.set(id, outcome);
  f.http.failures.set("ack-outcome", "5xx");
  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms.map(({ status }) => status)).toEqual(["accepted"]);
  expect(f.ledger.decisionOutcomeSent(id, 2)).toBe(true);
  expect(f.api.acknowledgedOutcomes).toEqual([]);

  f.api.pendingOutcomes.set(id, { ...outcome, status: "rejected", version: 3 });
  f.http.failures.delete("ack-outcome");
  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms.map(({ status }) => status)).toEqual([
    "accepted",
    "rejected",
  ]);
  expect(f.api.acknowledgedOutcomes).toEqual([id]);
  expect(f.ledger.decisionOutcomeSent(id, 3)).toBe(false);
  expect(f.api.pendingOutcomes.has(id)).toBe(false);
  expect(
    f.http.requests
      .filter(
        ({ method, path }) => method === "POST" && path.startsWith(receiptPath),
      )
      .map(({ path }) => path),
  ).toEqual([`${receiptPath}?version=2`, `${receiptPath}?version=3`]);
});

test("decision receipts survive ledger upgrades and only match the delivered version", async () => {
  const path = join(await tempDirectory(), "agent-dispatch.sqlite");
  const id = "00000000-0000-4000-8000-000000000009";
  const old = new Database(path, { create: true });
  old.run("CREATE TABLE dispatch_decision_outcomes (id TEXT PRIMARY KEY)");
  old.run("INSERT INTO dispatch_decision_outcomes (id) VALUES (?)", [id]);
  old.close();

  const ledger = new DispatchLedger(path);

  try {
    expect(ledger.decisionOutcomeSent(id)).toBe(true);
    expect(ledger.decisionOutcomeSent(id, 2)).toBe(false);
    ledger.recordDecisionOutcomeSent(id, 2);
  } finally {
    ledger.close();
  }

  const reopened = new DispatchLedger(path);

  try {
    expect(reopened.decisionOutcomeSent(id, 2)).toBe(true);
    expect(reopened.decisionOutcomeSent(id, 3)).toBe(false);
  } finally {
    reopened.close();
  }
});

test("a changed signing identity holds a sent decision receipt until it is restored", async () => {
  const f = await fixture({ decisionOutcomeDms: true, recheckIdentity: true });
  const id = "00000000-0000-4000-8000-000000000011";
  f.api.pendingOutcomes.set(id, {
    id,
    recordedByUserId: CAPTAIN_A,
    identifier: "D-00042-NAV",
    status: "accepted",
  });

  const identity = f.api.identity;
  let reads = 0;
  f.api.me = async () =>
    ++reads === 2 ? { ...identity, kind: "human" } : identity;
  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms).toHaveLength(1);
  expect(f.api.acknowledgedOutcomes).toEqual([]);
  expect(f.ledger.decisionOutcomeSent(id)).toBe(true);

  await f.dispatcher.step(signal);
  expect(f.chat.decisionDms).toHaveLength(1);
  expect(f.api.acknowledgedOutcomes).toEqual([id]);
});

test("first start records existing assignments without sending anything", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", assigneeId: CAPTAIN_A });
  f.api.add({ id: "i2", identifier: "PRJ-2", assigneeId: CAPTAIN_B });
  await f.dispatcher.step(signal);
  expect(f.chat.lines).toEqual([]);
  expect(f.ledger.initialised).toBe(true);
  expect(f.ledger.notified("i1", CAPTAIN_A)).toBe(true);
  expect(f.api.calls).toContain("assigned since=-");
});

test("polls with a since-cursor and notifies a direct assignment once", async () => {
  const f = await fixture();
  f.api.add({ id: "i0", identifier: "PRJ-0", assigneeId: CAPTAIN_A });
  await f.dispatcher.step(signal);
  const cursor = f.ledger.cursor;
  expect(cursor).toBeDefined();
  f.clock.advance(2 * MINUTE);
  f.api.add({ id: "i1", identifier: "PRJ-1" });
  f.api.change("i1", { assigneeId: CAPTAIN_A });
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["assigned PRJ-1 -> example-captain-a"]);
  // The cursor moved to the newest server time; the query overlaps it a little.
  expect(f.ledger.cursor).toBe(f.api.issues.get("i1")?.updatedAt);

  const since = f.api.calls
    .filter((call) => call.startsWith("assigned"))
    .at(-1);

  expect(since).toBe(
    `assigned since=${new Date(Date.parse(cursor ?? "") - 5 * MINUTE).toISOString()}`,
  );
  f.clock.advance(2 * MINUTE);
  f.api.change("i1", { title: "Renamed" });
  await f.dispatcher.step(signal);
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["assigned PRJ-1 -> example-captain-a"]);
});

test("reassignment to a different captain notifies that captain", async () => {
  const f = await fixture();
  await f.dispatcher.step(signal);
  f.api.add({ id: "i1", identifier: "PRJ-1", assigneeId: CAPTAIN_A });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  f.clock.advance(MINUTE);
  f.api.change("i1", { assigneeId: CAPTAIN_B });
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual([
    "assigned PRJ-1 -> example-captain-a",
    "assigned PRJ-1 -> example-captain-b",
  ]);
});

test("a legacy notice waits across restart for a human decision even when the issue version stays the same", async () => {
  const f = await fixture();
  await f.dispatcher.step(signal);
  f.clock.advance(MINUTE);
  f.api.add({ id: "i1", identifier: "EX-1", assigneeId: CAPTAIN_A });
  f.api.proposedDecisions.set("i1", [{ status: "proposed", hasChoices: true }]);
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual([]);
  f.ledger.close();
  const ledger = new DispatchLedger(f.path);
  const restarted = f.open(ledger);

  try {
    f.clock.advance(48 * HOUR);
    await restarted.step(signal);
    expect(f.chat.transcript()).toEqual([]);
    f.api.proposedDecisions.delete("i1");
    await restarted.step(signal);
    await restarted.step(signal);
    expect(f.chat.transcript()).toEqual(["assigned EX-1 -> example-captain-a"]);
  } finally {
    ledger.close();
  }
});

test("a Ready issue stays paused across restart until its blocking relation closes", async () => {
  const f = await fixture();
  f.api.add({
    id: "i1",
    identifier: "EX-1",
    readyForAgents: true,
    blocked: true,
  });
  await f.dispatcher.step(signal);
  expect(f.chat.offers()).toHaveLength(0);
  expect(f.ledger.tracked("i1")?.state).toBe("paused");
  f.ledger.close();
  const ledger = new DispatchLedger(f.path);
  const restarted = f.open(ledger);

  try {
    f.clock.advance(24 * HOUR);
    await restarted.step(signal);
    expect(f.chat.offers()).toHaveLength(0);
    expect(f.api.comments).toEqual([]);
    const stored = f.api.issues.get("i1");

    if (stored) {
      stored.blocked = false;
    }

    await restarted.step(signal);
    expect(f.chat.offers()).toHaveLength(1);
  } finally {
    ledger.close();
  }
});

test("an open offer is withdrawn if a human decision becomes pending before acceptance", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "EX-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.proposedDecisions.set("i1", [
    { status: "proposed", assigneeId: HUMAN },
  ]);
  await answer(f, "accept");
  expect(f.api.edits).toEqual([]);
  expect(f.chat.statuses()).toEqual(["withdrawn"]);
  expect(f.ledger.tracked("i1")?.state).toBe("paused");
  await f.dispatcher.step(signal);
  expect(f.chat.offers()).toHaveLength(1);
  f.api.proposedDecisions.delete("i1");
  await f.dispatcher.step(signal);
  expect(f.chat.offers()).toHaveLength(2);
  f.ledger.close();
});

test("a failed decision read holds one Ready issue while other Ready issues proceed", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "EX-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  expect(f.chat.offers().map((offer) => offer.issue)).toEqual(["EX-1"]);
  f.api.decisionFailures.add("i1");
  f.api.add({ id: "i2", identifier: "EX-2", readyForAgents: true });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.offers().map((offer) => offer.issue)).toEqual(["EX-1", "EX-2"]);
  expect(f.ledger.tracked("i1")?.state).not.toBe("paused");
  f.ledger.close();
});

test("assignments to the rear admiral, crew or people send nothing", async () => {
  const f = await fixture();
  await f.dispatcher.step(signal);
  f.api.add({ id: "i1", identifier: "PRJ-1", assigneeId: REAR_ADMIRAL });
  f.api.add({ id: "i2", identifier: "PRJ-2", assigneeId: CREW_A });
  f.api.add({ id: "i3", identifier: "PRJ-3", assigneeId: HUMAN });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.lines).toEqual([]);
});

test("an unreachable captain's notice waits for a later poll", async () => {
  const f = await fixture();
  await f.dispatcher.step(signal);
  f.chat.offline.add("example-captain-a");
  f.api.add({ id: "i1", identifier: "PRJ-1", assigneeId: CAPTAIN_A });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.lines).toEqual([]);
  f.chat.offline.delete("example-captain-a");
  f.clock.advance(HOUR);
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["assigned PRJ-1 -> example-captain-a"]);
});

test("ready offers skip human-directed captains without changing availability", async () => {
  const f = await fixture({ humanDirectedCaptains: ["example-captain-a"] });
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  expect(f.chat.offers().map((offer) => offer.account)).toEqual([
    "example-captain-b",
  ]);
});

test("offers rotate the first captain per issue and skip unavailable captains", async () => {
  const f = await fixture();
  f.api.agent(CAPTAIN_B).available = false;
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.add({ id: "i2", identifier: "PRJ-2", readyForAgents: true });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  f.api.add({ id: "i3", identifier: "PRJ-3", readyForAgents: true });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  // Captains in user ID order: captain-a, captain-b (unavailable), captain-c.
  expect(
    f.chat.offers().map((offer) => `${offer.issue} -> ${offer.account}`),
  ).toEqual([
    "PRJ-1 -> example-captain-a",
    "PRJ-2 -> example-captain-c",
    "PRJ-3 -> example-captain-c",
  ]);
});

test("issues outside the fleet's projects are never offered", async () => {
  const f = await fixture();
  f.api.add({
    id: "i1",
    identifier: "OUT-1",
    readyForAgents: true,
    projectId: OUTSIDE,
  });
  await f.dispatcher.step(signal);
  expect(f.chat.lines).toEqual([]);
});

test("no answer within the timeout counts as a decline", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.clock.advance(5 * MINUTE - 1);
  await f.dispatcher.tick(signal);
  expect(f.chat.offers()).toHaveLength(1);
  f.clock.advance(1);
  await f.dispatcher.tick(signal);
  await f.dispatcher.tick(signal);
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "timeout PRJ-1",
    "offer PRJ-1 -> example-captain-b",
  ]);
});

test("a shared issue waits for the fleet's turn, then passes on timeout without clearing Ready", async () => {
  const f = await fixture({ ladder: [] });
  f.api.identity.features = ["fleetOfferRotation"];
  f.api.agent(CAPTAIN_B).available = false;
  f.api.agent(CAPTAIN_C).available = false;
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });

  const slots = spyOn(f.api, "fleetOffer")
    .mockResolvedValueOnce({ kind: "waiting" })
    .mockResolvedValueOnce({ kind: "held", remainingMs: MINUTE })
    .mockResolvedValue({ kind: "waiting" });

  await f.dispatcher.step(signal);
  expect(f.chat.offers()).toHaveLength(0);

  f.clock.advance(15_000);
  await f.dispatcher.tick(signal);
  const claimed = slots.mock.calls[1]?.[1];

  expect(f.chat.offers()).toHaveLength(1);
  expect(f.ledger.tracked("i1")?.offer?.deadline).toBe(f.clock.now() + MINUTE);

  f.clock.advance(MINUTE);
  await f.dispatcher.tick(signal);
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "timeout PRJ-1",
  ]);
  expect(slots.mock.calls[2]?.[1]).toMatchObject({
    offerId: claimed?.offerId,
    release: true,
  });
  expect(f.api.issues.get("i1")?.readyForAgents).toBe(true);
  expect(f.api.edits).toEqual([]);
});

test("a token-mode gateway refreshes its capability and recovers a lost fleet claim", async () => {
  const f = await fixture();

  const slots = spyOn(f.api, "fleetOffer")
    .mockRejectedValueOnce(new Error("The claim response was lost"))
    .mockResolvedValue({ kind: "held", remainingMs: MINUTE });

  await f.dispatcher.step(signal);
  f.api.identity.features = ["fleetOfferRotation"];
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });

  await f.dispatcher.step(signal);
  expect(f.chat.offers()).toHaveLength(0);

  const firstClaim = slots.mock.calls[0]?.[1].offerId;
  expect(firstClaim).toBeDefined();
  expect(f.ledger.tracked("i1")?.fleetClaimId).toBe(firstClaim);

  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(slots.mock.calls[1]?.[1].offerId).toBe(firstClaim);
  expect(f.chat.offers()).toHaveLength(1);
});

test("a timeout leaves time for another captain in the same fleet", async () => {
  const f = await fixture();
  f.api.identity.features = ["fleetOfferRotation"];
  f.api.agent(CAPTAIN_C).available = false;
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  spyOn(f.api, "fleetOffer").mockResolvedValue({
    kind: "held",
    remainingMs: MINUTE,
  });

  await f.dispatcher.step(signal);
  f.clock.advance(MINUTE / 2);
  await f.dispatcher.tick(signal);
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "timeout PRJ-1",
    "offer PRJ-1 -> example-captain-b",
  ]);
  await answer(f, "accept");
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_B);
});

test("an accepted single-fleet offer is withdrawn if the initiative becomes shared", async () => {
  const f = await fixture();
  f.api.identity.features = ["fleetOfferRotation"];
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });

  const slots = spyOn(f.api, "fleetOffer")
    .mockResolvedValueOnce({ kind: "legacy" })
    .mockResolvedValue({ kind: "waiting" });

  await f.dispatcher.step(signal);
  spyOn(f.api, "assign").mockResolvedValue({ conflict: true });

  await answer(f, "accept");
  expect(slots.mock.calls[1]?.[1]).toMatchObject({ release: true });
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "withdrawn PRJ-1",
  ]);
  expect(f.ledger.tracked("i1")?.state).toBe("waiting");
});

test("accepting a shared issue sends the current fleet's turn with the assignment", async () => {
  const f = await fixture();
  f.api.identity.features = ["fleetOfferRotation"];
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });

  const slots = spyOn(f.api, "fleetOffer").mockResolvedValue({
    kind: "held",
    remainingMs: MINUTE,
  });

  const assign = spyOn(f.api, "assign");

  await f.dispatcher.step(signal);
  await answer(f, "accept");
  const offerId = slots.mock.calls[0]?.[1].offerId;

  expect(offerId).toBeDefined();
  expect(assign).toHaveBeenCalledWith(
    "i1",
    1,
    CAPTAIN_A,
    expect.any(AbortSignal),
    offerId,
  );
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
});

test("fixture evidence: a flagged issue accepted by the second captain", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  await answer(f, "decline");
  f.clock.advance(MINUTE);
  await answer(f, "accept");
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "offer PRJ-1 -> example-captain-b",
    "accepted PRJ-1",
  ]);
  expect(f.api.issues.get("i1")).toMatchObject({
    assigneeId: CAPTAIN_B,
    readyForAgents: false,
  });
  expect(f.api.edits).toEqual([
    { issue: "i1", body: { version: 1, assigneeId: CAPTAIN_B } },
  ]);
  // The acceptance is not announced again as a direct assignment.
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toHaveLength(3);
});

test("a version conflict re-reads the issue and retries the assignment", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.beforeAssign = (issue) => {
    issue.version += 1;
  };

  await answer(f, "accept");
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
  expect(f.chat.statuses()).toEqual(["accepted"]);
});

test("acceptance after someone else took the issue stops and says so", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.beforeAssign = (issue) => {
    issue.assigneeId = HUMAN;
    issue.readyForAgents = false;
    issue.version += 1;
  };

  await answer(f, "accept");
  expect(f.api.issues.get("i1")?.assigneeId).toBe(HUMAN);
  expect(f.chat.statuses()).toEqual(["taken"]);
  await f.dispatcher.tick(signal);
  expect(f.chat.offers()).toHaveLength(1);
});

test("a failed assignment write is retried and reported once", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.failAssign = 2;
  await answer(f, "accept").catch(() => {});
  await f.dispatcher.tick(signal);
  expect(f.chat.statuses()).toEqual(["retrying"]);
  // A failed step waits for the next poll interval, never sooner.
  await f.dispatcher.tick(signal);
  expect(f.api.issues.get("i1")?.assigneeId).toBeNull();
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.tick(signal);
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
  expect(f.chat.statuses()).toEqual(["retrying", "accepted"]);
});

test("ladder: rounds wait 1, 3, 6 and 12 hours from the end of the previous round", async () => {
  const f = await fixture();
  f.api.agents = f.api.agents.filter(
    (agent) => agent.userId !== CAPTAIN_B && agent.userId !== CAPTAIN_C,
  );
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  const rounds: number[] = [];
  const start = f.clock.now();

  for (let minute = 0; minute <= 23 * 60; minute++) {
    const before = f.chat.offers().length;
    await f.dispatcher.tick(signal);

    if (f.chat.offers().length > before) {
      rounds.push((f.clock.now() - start) / MINUTE);
    }

    f.clock.advance(MINUTE);
  }

  // Offers at 0 (from step), then each round 5 minutes of asking plus the wait.
  expect(rounds).toEqual([5 + 60, 65 + 5 + 180, 250 + 5 + 360, 615 + 5 + 720]);
  expect(f.chat.statuses().at(-1)).toBe("gave-up");
});

test("fixture evidence: nobody takes it, a shortened ladder ends in a comment and a cleared flag", async () => {
  const f = await fixture({ ladder: [MINUTE, 2 * MINUTE] });
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);

  for (let step = 0; step < 60; step++) {
    f.clock.advance(MINUTE);
    const offer = f.chat.offers().at(-1);

    if (offer && f.dispatcher && step % 7 === 0) {
      await answer(f, "decline");
    }

    await f.dispatcher.tick(signal);
  }

  expect(f.api.comments).toHaveLength(1);
  expect(f.api.comments[0]?.body).toContain(
    "No captain in this fleet could take this issue after 3 rounds",
  );
  expect(f.api.issues.get("i1")?.readyForAgents).toBe(false);
  expect(f.chat.offers()).toHaveLength(9);
  expect(f.chat.statuses().at(-1)).toBe("gave-up");
  expect(f.ledger.tracked("i1")?.state).toBe("done");
  // Still unflagged: the next polls do nothing.
  await f.dispatcher.step(signal);
  expect(f.chat.offers()).toHaveLength(9);
  // A person flags it again: it starts over.
  f.api.change("i1", { readyForAgents: true });
  await f.dispatcher.step(signal);
  expect(f.chat.offers()).toHaveLength(10);
});

test("tracker-scoped Ready offers require a matching parent on both reads", async () => {
  const parentId = "00000000-0000-4000-8000-000000000034";
  const f = await fixture({ http: true, readyOfferParentId: parentId });
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true, parentId });
  f.api.add({ id: "i2", identifier: "PRJ-2", readyForAgents: true });
  f.api.add({ id: "i3", identifier: "PRJ-3", parentId });

  await f.dispatcher.step(signal);

  expect(f.chat.offers().map(({ issue }) => issue)).toEqual(["PRJ-1"]);

  const child = f.api.issues.get("i1");

  if (!child) {
    throw new Error("Missing test issue");
  }

  // The detail response can lose the parent without a version change.
  delete child.parentId;
  await answer(f, "accept");

  expect(f.api.edits).toEqual([]);
  expect(f.api.issues.get("i1")?.readyForAgents).toBe(true);

  child.parentId = parentId;
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);

  expect(f.chat.offers().map(({ issue }) => issue)).toEqual(["PRJ-1", "PRJ-1"]);
});

test("an issue assigned, unflagged, closed or archived under an open offer is withdrawn", async () => {
  for (const [patch, reason] of [
    [{ assigneeId: HUMAN }, "it is now assigned"],
    [{ readyForAgents: false }, "it is no longer ready for agents"],
    [{ stateType: "completed", readyForAgents: false }, "it is closed"],
    [{ archived: true }, "it was archived"],
  ] as const) {
    const f = await fixture();
    f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
    await f.dispatcher.step(signal);
    f.api.change("i1", patch);
    f.clock.advance(MINUTE);
    await f.dispatcher.step(signal);
    const last = f.chat.lines.at(-1);
    expect(last?.kind === "status" && last.event.kind).toBe("withdrawn");
    expect(last?.kind === "status" && last.event.text).toContain(reason);
    // A late acceptance does nothing.
    await answer(f, "accept");
    expect(f.api.edits).toEqual([]);
  }
});

test("fixture evidence: a restart mid-offer keeps waiting for the same offer", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  const offer = f.chat.lastOffer();
  f.ledger.close();
  f.clock.advance(2 * MINUTE);
  const restarted = f.open();
  await restarted.step(signal);
  // No second offer after the restart, and the original answer still counts.
  expect(f.chat.offers()).toHaveLength(1);
  await restarted.answer(
    {
      account: offer.account,
      offerID: offer.offerID,
      answer: "accept",
      replyTo: offer.messageID,
      at: f.clock.now(),
    },
    signal,
  );
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
});

test("assigned-only mode suspends existing Ready for agents timers and answers", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.add({ id: "i2", identifier: "PRJ-2", readyForAgents: true });
  f.ledger.save({
    issue: "i2",
    identifier: "PRJ-2",
    title: "Fixture issue",
    state: "clearing",
    round: 0,
    start: 0,
    order: [],
    position: 0,
    updatedAt: f.clock.now(),
  });
  const offer = f.chat.lastOffer();

  const oldAnswer = {
    account: offer.account,
    offerID: offer.offerID,
    answer: "accept" as const,
    replyTo: offer.messageID,
    at: f.clock.now(),
  };

  f.ledger.close();
  const ledger = new DispatchLedger(f.path);
  const restarted = f.open(ledger, false);

  try {
    await restarted.answer(oldAnswer, signal);
    f.clock.advance(10 * MINUTE);
    await restarted.step(signal);
    expect(f.chat.transcript()).toEqual(["offer PRJ-1 -> example-captain-a"]);
    expect(f.api.edits).toEqual([]);
    expect(ledger.tracked("i2")?.state).toBe("clearing");
    expect(f.api.issues.get("i2")?.readyForAgents).toBe(true);
  } finally {
    ledger.close();
  }
});

test("a pending acceptance remains in the legacy scan when Ready offers turn off", async () => {
  const f = await fixture();
  await f.dispatcher.step(signal);
  f.clock.advance(10 * MINUTE);
  f.api.add({ id: "i1", identifier: "PRJ-1", assigneeId: CAPTAIN_A });
  const firstUpdate = f.api.issues.get("i1")?.updatedAt;
  const now = f.clock.now();

  f.ledger.save({
    issue: "i1",
    identifier: "PRJ-1",
    title: "Fixture",
    state: "accepting",
    round: 0,
    start: 0,
    order: [CAPTAIN_A],
    position: 0,
    updatedAt: now,
    offer: {
      id: "offer-fixture",
      captain: CAPTAIN_A,
      account: "example-captain-a",
      askedAt: now,
      deadline: now + MINUTE,
    },
  });
  const readIssue = f.api.issue.bind(f.api);
  f.api.issue = async () => {
    throw new DispatchApiError(503, "fixture detail unavailable");
  };

  f.clock.advance(10 * MINUTE);
  f.api.add({ id: "i2", identifier: "PRJ-2", assigneeId: CAPTAIN_B });
  await f.dispatcher.step(signal);
  expect(f.ledger.cursor).toBe(firstUpdate);
  expect(f.ledger.tracked("i1")?.state).toBe("accepting");
  f.api.issue = readIssue;
  f.ledger.close();
  const ledger = new DispatchLedger(f.path);

  try {
    await f.open(ledger, false).step(signal);
    expect(f.chat.transcript()).toContain(
      "assigned PRJ-1 -> example-captain-a",
    );
    expect(ledger.tracked("i1")?.state).toBe("accepting");
  } finally {
    ledger.close();
  }
});

test("a restart after a deadline passed moves on to the next captain", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.ledger.close();
  f.clock.advance(10 * MINUTE);
  const restarted = f.open();
  await restarted.step(signal);
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "timeout PRJ-1",
    "offer PRJ-1 -> example-captain-b",
  ]);
});

test("untrusted or uncorrelated answers are ignored", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  const offer = f.chat.lastOffer();
  await answer(f, "accept", { account: "example-captain-b" });
  await answer(f, "accept", { replyTo: "msg-other" });
  await answer(f, "accept", { offerID: "offer-0000000000000000" });
  await answer(f, "accept", { at: f.clock.now() + 5 * MINUTE + 1 });
  await answer(f, "decline", { account: "EXAMPLE-CAPTAIN_B" });
  expect(f.api.edits).toEqual([]);
  expect(f.chat.offers()).toHaveLength(1);
  // Account names compare without case under IRC folding.
  await answer(f, "accept", { account: offer.account.toUpperCase() });
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
  // A second answer to a finished offer changes nothing.
  await answer(f, "decline");
  expect(f.chat.statuses()).toEqual(["accepted"]);
});

test("captains whose chat account is not enrolled are never addressed", async () => {
  const f = await fixture({ enrolled: ["example-captain-b"] });
  await f.dispatcher.step(signal);
  f.api.add({ id: "i1", identifier: "PRJ-1", assigneeId: CAPTAIN_A });
  f.api.add({ id: "i2", identifier: "PRJ-2", readyForAgents: true });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["offer PRJ-2 -> example-captain-b"]);
});

test("an older API without readyForAgents runs direct assignments only", async () => {
  const f = await fixture();
  f.api.legacy = true;
  f.api.add({ id: "i1", identifier: "PRJ-1" });
  await f.dispatcher.step(signal);
  f.api.change("i1", { assigneeId: CAPTAIN_A });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  expect(f.dispatcher.readyForAgentsAvailable).toBe(false);
  expect(f.chat.transcript()).toEqual(["assigned PRJ-1 -> example-captain-a"]);
  expect(f.chat.offers()).toEqual([]);
});

test("a token that is not this fleet's rear admiral turns dispatch off", async () => {
  const f = await fixture();
  f.api.identity = {
    userId: HUMAN,
    kind: "human",
    agentRank: null,
    fleetId: null,
  };
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.identity = {
    userId: REAR_ADMIRAL,
    kind: "agent",
    agentRank: "rearAdmiral",
    fleetId: OTHER_FLEET,
  };
  await f.dispatcher.step(signal);
  expect(f.chat.lines).toEqual([]);
  expect(f.api.calls.filter((call) => call.startsWith("assigned"))).toEqual([]);
});

test("run: polls once per interval, keeps going after a failed poll and never hot-loops", async () => {
  const controller = new AbortController();
  const waits: number[] = [];
  let advance = (_ms: number) => {};

  const f = await fixture({
    wait: async (ms) => {
      waits.push(ms);
      advance(ms);

      if (waits.length === 5) {
        controller.abort();
      }
    },
  });

  advance = (ms) => f.clock.advance(ms);
  const polls: number[] = [];
  f.api.beforeFleet = async () => {
    polls.push(f.clock.now());

    if (polls.length === 2) {
      throw new Error("Subspace API unreachable");
    }
  };

  await f.dispatcher.run(controller.signal);
  // Every pause is one poll interval, including the one after the failure.
  expect(waits).toEqual(Array(5).fill(2 * MINUTE));
  const start = polls[0] ?? 0;
  expect(polls.map((at) => (at - start) / MINUTE)).toEqual([0, 2, 4, 6, 8]);
  // The poll after the failure read assignments again.
  expect(
    f.api.calls.filter((call) => call.startsWith("assigned")),
  ).toHaveLength(4);
});

test("run: an abort during an API call stops the loop without an error", async () => {
  const f = await fixture({
    wait: async () => {
      throw new Error("no pause expected");
    },
  });

  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  f.api.beforeFleet = (requestSignal) =>
    new Promise<void>((_, reject) => {
      started.resolve();
      requestSignal.addEventListener(
        "abort",
        () => reject(requestSignal.reason),
        { once: true },
      );
    });
  const running = f.dispatcher.run(controller.signal);
  await started.promise;
  controller.abort();
  await running;
  expect(f.api.calls).toEqual(["fleet example-fleet"]);
});

test("run: a pending answer wakes the pause so the next step is not late", async () => {
  const controller = new AbortController();
  const woken = Promise.withResolvers<void>();
  let pauses = 0;

  const f = await fixture({
    wait: (_ms, pauseSignal) =>
      new Promise<void>((resolve) => {
        pauses++;

        if (pauseSignal.aborted) {
          return resolve();
        }

        pauseSignal.addEventListener(
          "abort",
          () => {
            woken.resolve();
            resolve();
          },
          { once: true },
        );
      }),
  });

  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  const running = f.dispatcher.run(controller.signal);

  while (f.chat.offers().length === 0) {
    await Bun.sleep(1);
  }

  await answer(f, "decline");
  await woken.promise;
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "offer PRJ-1 -> example-captain-b",
  ]);
  controller.abort();
  await running;
  expect(pauses).toBeGreaterThanOrEqual(1);
});

test("an outage of the rear admiral's own chat connection holds the offer without using a round", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  f.chat.down = true;

  for (let poll = 0; poll < 5; poll++) {
    await f.dispatcher.step(signal);
    f.clock.advance(2 * MINUTE);
  }

  expect(f.chat.lines).toEqual([]);
  expect(f.ledger.tracked("i1")).toMatchObject({
    state: "asking",
    round: 1,
    position: 0,
  });
  f.chat.down = false;
  await f.dispatcher.step(signal);
  // The first captain is asked; nobody was skipped while the link was down.
  expect(f.chat.transcript()).toEqual(["offer PRJ-1 -> example-captain-a"]);
  expect(f.ledger.tracked("i1")?.round).toBe(1);
  await answer(f, "accept");
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
});

test("an assignment notice the chat can never carry is skipped once, without holding the cursor", async () => {
  const { log, lines } = capturedLog();
  const f = await fixture({ log });
  await f.dispatcher.step(signal);
  f.chat.undeliverable.add("PRJ 1");
  f.api.add({ id: "i1", identifier: "PRJ 1", assigneeId: CAPTAIN_A });
  f.clock.advance(MINUTE);
  f.api.add({ id: "i2", identifier: "PRJ-2", assigneeId: CAPTAIN_B });
  f.clock.advance(MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["assigned PRJ-2 -> example-captain-b"]);
  expect(f.ledger.notified("i1", CAPTAIN_A)).toBe(true);
  // The cursor moves past the refused notice instead of holding at it.
  expect(f.ledger.cursor).toBe(f.api.issues.get("i2")?.updatedAt);

  for (let poll = 0; poll < 3; poll++) {
    f.clock.advance(2 * MINUTE);
    await f.dispatcher.step(signal);
  }

  expect(f.chat.refused).toEqual(["assigned PRJ 1"]);
  expect(
    lines.filter((line) => line.includes("skipped an assignment notice")),
  ).toHaveLength(1);
});

test("a ready issue the chat can never carry is skipped once, and other issues are still offered", async () => {
  const { log, lines } = capturedLog();
  const f = await fixture({ log });
  f.chat.undeliverable.add("PRJ 1");
  f.api.add({ id: "i1", identifier: "PRJ 1", readyForAgents: true });
  f.api.add({ id: "i2", identifier: "PRJ-2", readyForAgents: true });
  await f.dispatcher.step(signal);
  expect(f.chat.offers().map((offer) => offer.issue)).toEqual(["PRJ-2"]);
  expect(f.ledger.tracked("i1")).toMatchObject({
    state: "done",
    outcome: "undeliverable",
    doneVersion: 1,
  });

  // Never retried as if our chat connection were down.
  for (let poll = 0; poll < 3; poll++) {
    f.clock.advance(2 * MINUTE);
    await f.dispatcher.step(signal);
  }

  expect(f.chat.refused).toEqual(["offer PRJ 1"]);
  expect(
    lines.filter((line) => line.includes("skipped a ready issue")),
  ).toHaveLength(1);
  // The other issue went on: its offer timed out and the next captain was asked.
  expect(f.chat.offers().map((offer) => offer.issue)).toEqual([
    "PRJ-2",
    "PRJ-2",
  ]);
  // A changed issue is considered again.
  f.api.change("i1", { identifier: "PRJ-1" });
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.offers().some((offer) => offer.issue === "PRJ-1")).toBe(true);
});

test("a decline whose next offer could not be sent moves on before the old deadline", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.chat.down = true;
  await expect(answer(f, "decline")).rejects.toThrow("IRC unavailable");
  f.chat.down = false;
  f.clock.advance(MINUTE);
  await f.dispatcher.tick(signal);
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "offer PRJ-1 -> example-captain-b",
  ]);
});

test("first start waits for the fleet's first captain before it records and notifies", async () => {
  const f = await fixture();
  const captains = f.api.agents;
  f.api.agents = captains.filter((agent) => agent.rank !== "captain");
  f.api.add({ id: "i1", identifier: "PRJ-1", assigneeId: CAPTAIN_A });
  await f.dispatcher.step(signal);
  expect(f.ledger.initialised).toBe(false);
  f.api.agents = captains;
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.ledger.initialised).toBe(true);
  expect(f.chat.lines).toEqual([]);
  f.clock.advance(2 * MINUTE);
  f.api.add({ id: "i2", identifier: "PRJ-2", assigneeId: CAPTAIN_A });
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["assigned PRJ-2 -> example-captain-a"]);
});

test("an older API: an open offer is withdrawn once the issue read lacks readyForAgents", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.legacy = true;
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.dispatcher.readyForAgentsAvailable).toBe(false);
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "withdrawn PRJ-1",
  ]);
  expect(f.api.calls).toContain("issue i1");
  await answer(f, "accept");
  expect(f.api.edits).toEqual([]);
  // Nothing more is read or sent while the field is missing.
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.lines).toHaveLength(2);
});

/** The asked captain accepts the last offer, through `dispatcher`. */
function accept(f: Fixture, dispatcher: AgentDispatcher) {
  const offer = f.chat.lastOffer();

  return dispatcher.answer(
    {
      account: offer.account,
      offerID: offer.offerID,
      answer: "accept",
      replyTo: offer.messageID,
      at: f.clock.now(),
    },
    signal,
  );
}

test("an identity without a fleet, or of another fleet, is not this fleet's rear admiral", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });

  for (const fleetId of [null, OTHER_FLEET]) {
    f.api.identity = { ...f.api.identity, fleetId };
    await f.dispatcher.step(signal);
  }

  expect(f.chat.lines).toEqual([]);
  expect(
    f.api.calls.filter(
      (call) => call.startsWith("assigned") || call === "ready",
    ),
  ).toEqual([]);
  f.api.identity = { ...f.api.identity, fleetId: FLEET };
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["offer PRJ-1 -> example-captain-a"]);
});

test("an answer after a restart writes nothing until this process confirms its API identity", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.ledger.close();
  // The restarted process holds another fleet's rear admiral credential.
  f.api.identity = { ...f.api.identity, fleetId: OTHER_FLEET };
  const ledger = new DispatchLedger(f.path);
  const restarted = f.open(ledger);
  f.api.calls.length = 0;
  await accept(f, restarted);
  // The identity is checked first; the issue is not even read.
  expect(f.api.calls).toEqual(["fleet example-fleet", "me"]);
  expect(f.api.edits).toEqual([]);
  // The acceptance is kept for a confirmed identity, not lost.
  expect(ledger.tracked("i1")).toMatchObject({ state: "accepting" });
  f.clock.advance(2 * MINUTE);
  await restarted.step(signal);
  expect(f.api.edits).toEqual([]);
  f.api.identity = { ...f.api.identity, fleetId: FLEET };
  f.clock.advance(2 * MINUTE);
  await restarted.step(signal);
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
  expect(f.api.edits).toHaveLength(1);
  expect(f.chat.statuses()).toEqual(["accepted"]);
  ledger.close();
});

test("a signing proxy that changes identity cannot resume a pending assignment", async () => {
  const f = await fixture({ recheckIdentity: true });
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  const enrolled = f.api.identity;

  f.api.identity = { ...enrolled, userId: "different-rear-admiral" };
  await accept(f, f.dispatcher);
  expect(f.api.edits).toEqual([]);
  expect(f.ledger.tracked("i1")).toMatchObject({ state: "accepting" });

  f.api.identity = enrolled;
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
});

test("losing the signing identity cancels an in-flight assigned work scan", async () => {
  const f = await fixture({ recheckIdentity: true });
  const scans: AbortSignal[] = [];

  const dispatcher = f.open(f.ledger, false, {
    start(_captains, scan) {
      scans.push(scan);
    },
    drain() {},
  });

  const enrolled = f.api.identity;

  await dispatcher.step(signal);

  expect(scans.map((scan) => scan.aborted)).toEqual([false]);

  f.api.identity = { ...enrolled, userId: "different-rear-admiral" };
  await dispatcher.step(signal);

  expect(scans.map((scan) => scan.aborted)).toEqual([true]);

  f.api.identity = enrolled;
  await dispatcher.step(signal);

  expect(scans.map((scan) => scan.aborted)).toEqual([true, false]);
});

test("an answer before the first poll confirms the identity, then assigns", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.ledger.close();
  const ledger = new DispatchLedger(f.path);
  const restarted = f.open(ledger);
  f.api.calls.length = 0;
  await accept(f, restarted);
  expect(f.api.calls.slice(0, 2)).toEqual(["fleet example-fleet", "me"]);
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_A);
  ledger.close();
});

test("unknown fleet membership defers an offer, and after a restart is read before the acceptance write", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  // Membership cannot be read: nothing is offered rather than permitted.
  f.api.failProjects = 1;
  await f.dispatcher.step(signal);
  expect(f.chat.lines).toEqual([]);
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.chat.transcript()).toEqual(["offer PRJ-1 -> example-captain-a"]);
  f.ledger.close();
  // The issue's project left the fleet while the gateway restarted.
  f.api.fleetProjectIDs = new Set();
  const ledger = new DispatchLedger(f.path);
  const restarted = f.open(ledger);
  await accept(f, restarted);
  expect(f.api.edits).toEqual([]);
  expect(ledger.tracked("i1")).toMatchObject({
    state: "done",
    outcome: "withdrawn:moved",
  });
  expect(f.chat.statuses()).toEqual(["withdrawn"]);
  ledger.close();
});

test("a former primary withdraws its stale offer and resumes if the project returns", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  f.api.fleetProjectIDs = new Set();
  await answer(f, "accept");
  expect(f.api.edits).toEqual([]);
  expect(f.ledger.tracked("i1")?.outcome).toBe("withdrawn:moved");

  f.api.fleetProjectIDs = new Set([PROJECT]);
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(
    f.chat.transcript().filter((line) => line.startsWith("offer")),
  ).toHaveLength(2);
  expect(f.api.issues.get("i1")?.version).toBe(1);
});

test("membership older than one poll interval is read again before the acceptance write; a failed read defers it", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  // No poll for longer than the interval; the answer is still in time.
  f.clock.advance(3 * MINUTE);
  f.api.failProjects = 1;
  await answer(f, "accept").catch(() => {});
  expect(f.api.edits).toEqual([]);
  expect(f.ledger.tracked("i1")?.state).toBe("accepting");
  // The project leaves the fleet before membership can be read again.
  f.api.fleetProjectIDs = new Set();
  f.clock.advance(2 * MINUTE);
  await f.dispatcher.step(signal);
  expect(f.api.edits).toEqual([]);
  expect(f.ledger.tracked("i1")).toMatchObject({
    state: "done",
    outcome: "withdrawn:moved",
  });
});

for (const [variant, change, reason] of [
  [
    "removed from the fleet",
    (f: Fixture) => {
      f.api.agents = f.api.agents.filter((a) => a.userId !== CAPTAIN_A);
    },
    "is no longer a captain in this fleet",
  ],
  [
    "demoted",
    (f: Fixture) => {
      f.api.agent(CAPTAIN_A).rank = "crew";
    },
    "is no longer a captain in this fleet",
  ],
  [
    "mapped to another chat account",
    (f: Fixture) => {
      f.api.agent(CAPTAIN_A).name = "captain-z";
    },
    "its captain agent no longer maps to that chat account",
  ],
] as const) {
  test(`a captain ${variant} between acceptance and a retried write is not assigned; the round continues`, async () => {
    const f = await fixture();
    f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
    await f.dispatcher.step(signal);
    f.api.failAssign = 1;
    await answer(f, "accept").catch(() => {});
    expect(f.chat.statuses()).toEqual(["retrying"]);
    change(f);
    f.clock.advance(2 * MINUTE);
    await f.dispatcher.step(signal);
    expect(f.api.edits).toEqual([]);
    expect(f.api.issues.get("i1")?.assigneeId).toBeNull();
    expect(f.chat.transcript()).toEqual([
      "offer PRJ-1 -> example-captain-a",
      "retrying PRJ-1",
      "withdrawn PRJ-1",
      "offer PRJ-1 -> example-captain-b",
    ]);
    const first = f.chat.offers()[0];

    const refused = f.chat.lines.find(
      (line) => line.kind === "status" && line.event.kind === "withdrawn",
    );

    expect(refused?.kind === "status" ? refused.event : undefined).toEqual({
      kind: "withdrawn",
      offerID: first?.offerID,
      issue: "PRJ-1",
      text: `Withdrew offer ${first?.offerID} for PRJ-1: example-captain-a accepted, but ${reason}. Asking the next captain.`,
      replyTo: first?.messageID,
    });
    // The round goes on from the ledger, which kept its place.
    expect(f.ledger.tracked("i1")).toMatchObject({
      state: "asking",
      round: 1,
      position: 1,
      offer: { captain: CAPTAIN_B, account: "example-captain-b" },
    });
    expect(f.ledger.tracked("i1")?.outcome).toBeUndefined();
    // A late repeat of the refused acceptance counts for nothing.
    await f.dispatcher.answer(
      {
        account: "example-captain-a",
        offerID: first?.offerID ?? "",
        answer: "accept",
        replyTo: first?.messageID,
        at: f.clock.now(),
      },
      signal,
    );
    expect(f.api.edits).toEqual([]);
    await answer(f, "accept");
    expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_B);
    expect(f.chat.statuses()).toEqual(["retrying", "withdrawn", "accepted"]);
  });
}

test("a roster older than one poll interval is read again before the acceptance write", async () => {
  const f = await fixture();
  f.api.add({ id: "i1", identifier: "PRJ-1", readyForAgents: true });
  await f.dispatcher.step(signal);
  // No poll for longer than the interval; the answer is still in time.
  f.clock.advance(3 * MINUTE);
  f.api.agents = f.api.agents.filter((a) => a.userId !== CAPTAIN_A);
  f.api.calls.length = 0;
  await answer(f, "accept");
  expect(f.api.calls).toContain("fleet example-fleet");
  expect(f.api.edits).toEqual([]);
  expect(f.chat.transcript()).toEqual([
    "offer PRJ-1 -> example-captain-a",
    "withdrawn PRJ-1",
    "offer PRJ-1 -> example-captain-b",
  ]);
  // A roster read within the interval is used as it is.
  f.api.calls.length = 0;
  await answer(f, "accept");
  expect(f.api.calls).not.toContain("fleet example-fleet");
  expect(f.api.issues.get("i1")?.assigneeId).toBe(CAPTAIN_B);
});

test("a first start too long for one poll records existing assignments over several polls, without blocking offers", async () => {
  const f = await fixture();
  f.api.listingLimit = 2;

  for (let n = 1; n <= 5; n++) {
    f.api.add({ id: `i${n}`, identifier: `PRJ-${n}`, assigneeId: CAPTAIN_A });
  }

  f.api.add({ id: "r1", identifier: "PRJ-R", readyForAgents: true });
  await f.dispatcher.step(signal);
  expect(f.ledger.initialised).toBe(false);
  expect(f.ledger.assignmentWalk).toMatchObject({ cursor: "2" });
  // The rest of the poll is not blocked by the unfinished listing.
  expect(f.chat.transcript()).toEqual(["offer PRJ-R -> example-captain-a"]);
  // A restart goes on from the saved cursor.
  f.ledger.close();
  const ledger = new DispatchLedger(f.path);
  const restarted = f.open(ledger);

  for (let poll = 0; poll < 2; poll++) {
    f.clock.advance(2 * MINUTE);
    await restarted.step(signal);
  }

  expect(ledger.initialised).toBe(true);
  expect(ledger.assignmentWalk).toBeUndefined();
  expect(f.api.calls.filter((call) => call.startsWith("assigned"))).toEqual([
    "assigned since=-",
    "assigned since=- from=2",
    "assigned since=- from=4",
  ]);

  for (let n = 1; n <= 5; n++) {
    expect(ledger.notified(`i${n}`, CAPTAIN_A)).toBe(true);
  }

  expect(f.chat.transcript()).toEqual(["offer PRJ-R -> example-captain-a"]);
  // A later listing longer than one poll still reaches a new assignment.
  f.clock.advance(2 * MINUTE);
  f.api.add({ id: "i6", identifier: "PRJ-6", assigneeId: CAPTAIN_B });

  for (let poll = 0; poll < 4; poll++) {
    await restarted.step(signal);
    f.clock.advance(2 * MINUTE);
  }

  expect(
    f.chat.transcript().filter((line) => line.startsWith("assigned")),
  ).toEqual(["assigned PRJ-6 -> example-captain-b"]);
  ledger.close();
});

test("legacy waits are rechecked fairly and a read failure or departed captain does not delay a new notice", async () => {
  const f = await fixture();
  const dispatcher = f.open(f.ledger, false);

  const heldIds = Array.from(
    { length: 25 },
    (_, index) => `held-${String(index).padStart(2, "0")}`,
  );

  try {
    await dispatcher.step(signal);
    f.clock.advance(MINUTE);

    for (const [index, id] of heldIds.entries()) {
      f.api.add({
        id,
        identifier: `EX-${index + 10}`,
        assigneeId: CAPTAIN_A,
        blocked: true,
      });
    }

    f.api.add({
      id: "departed",
      identifier: "EX-2",
      assigneeId: CAPTAIN_B,
      blocked: true,
    });
    await dispatcher.step(signal);
    expect(f.ledger.heldAssignmentNotices()).toHaveLength(26);
    f.api.agents = f.api.agents.filter(({ userId }) => userId !== CAPTAIN_B);

    for (const id of ["held-00", "held-01", "held-24"]) {
      f.api.change(id, { blocked: false });
    }

    f.api.decisionFailures.add("held-00");
    f.api.add({ id: "new", identifier: "EX-3", assigneeId: CAPTAIN_A });
    f.api.calls.length = 0;
    await dispatcher.step(signal);
    expect(
      f.ledger
        .heldAssignmentNotices()
        .some(({ issue }) => issue === "departed"),
    ).toBe(false);
    expect(f.api.calls).not.toContain("issue departed");
    expect(
      f.api.calls.filter((call) => call.startsWith("issue held-")),
    ).toHaveLength(20);
    expect(f.chat.transcript()).toEqual([
      "assigned EX-11 -> example-captain-a",
      "assigned EX-3 -> example-captain-a",
    ]);
    f.api.decisionFailures.clear();
    await dispatcher.step(signal);
    expect(f.chat.transcript()).toContain(
      "assigned EX-34 -> example-captain-a",
    );
    expect(f.chat.transcript()).toContain(
      "assigned EX-10 -> example-captain-a",
    );
  } finally {
    f.ledger.close();
  }
});
