import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import pino from "pino";
import { AssignedWork } from "../src/coordination/fleet/dispatch/assigned-work";
import {
  DispatchApiError,
  type DispatchIssue,
} from "../src/coordination/fleet/dispatch/api";
import { DispatchLedger } from "../src/coordination/fleet/dispatch/ledger";
import {
  CAPTAIN_A,
  CAPTAIN_B,
  Clock,
  HOUR,
  MINUTE,
  answer,
  fixture,
  removeDirectories,
  tempDirectory,
} from "./agent-dispatch-fixture";

afterEach(removeDirectories);

const captain = { userId: CAPTAIN_A, account: "captain-a", name: "captain-a" };
const signal = new AbortController().signal;

function pending(overrides: Partial<DispatchIssue> = {}): DispatchIssue {
  return {
    id: "issue-1",
    identifier: "EX-1",
    title: "Fixture issue",
    projectId: "project",
    version: 1,
    updatedAt: "2026-11-24T00:00:00Z",
    assignee: {
      userId: CAPTAIN_A,
      kind: "agent",
      rank: "captain",
      fleetId: "fleet",
    },
    readyForAgents: false,
    stateType: "backlog",
    archived: false,
    ...overrides,
  };
}

test("assigned work waits for crew and reminds a captain only while the issue is still waiting", async () => {
  const clock = new Clock();
  const ledger = new DispatchLedger(":memory:");
  let issue = pending();

  const archived = pending({
    id: "archived-issue",
    identifier: "EX-2",
    archived: true,
  });

  let capacity = false;
  let probes = 0;
  const asks: string[] = [];

  const work = new AssignedWork({
    escalate: () => true,
    offersEnabled: true,
    api: {
      async comment() {},
      async assignedIssues(accounts, since, _cursor, _signal, filter) {
        expect(accounts).toEqual([CAPTAIN_A]);

        if (filter === "closed") {
          expect(since).toBeDefined();

          return { items: [], next: undefined };
        }

        expect(since).toBeUndefined();

        return { items: [archived, issue], next: undefined };
      },
      async issue(id) {
        expect(id).toBe(issue.id);

        return issue;
      },
    },
    requests: {
      async hasCapacity(target) {
        expect(target).toEqual(captain);
        probes++;

        return capacity;
      },
      async ask(target, ticket) {
        expect(target).toEqual(captain);
        asks.push(ticket.identifier);

        return "unconfirmed";
      },
    },
    ledger,
    reminderMs: 4 * HOUR,
    captainIntervalMs: HOUR / 12,
    log: pino({ level: "silent" }),
    now: clock.now,
  });

  try {
    await work.poll([captain], signal);
    expect(probes).toBe(1);
    expect(asks).toEqual([]);

    capacity = true;
    await work.poll([captain], signal);
    expect(asks).toEqual(["EX-1"]);

    clock.advance(4 * HOUR - 1);
    await work.poll([captain], signal);
    expect(probes).toBe(2);

    clock.advance(1);
    issue = { ...issue, stateType: "unstarted" };
    await work.poll([captain], signal);
    expect(asks).toEqual(["EX-1", "EX-1"]);

    clock.advance(4 * HOUR);
    issue = { ...issue, stateType: "started" };
    await work.poll([captain], signal);
    expect(asks).toHaveLength(2);
  } finally {
    ledger.close();
  }
});

test("an issue reassigned during the capacity probe is not sent to its former captain", async () => {
  const ledger = new DispatchLedger(":memory:");
  const issue = pending();
  let probed = false;
  let asked = false;

  const work = new AssignedWork({
    escalate: () => true,
    offersEnabled: true,
    api: {
      async comment() {},
      async assignedIssues() {
        return { items: [issue], next: undefined };
      },
      async issue() {
        expect(probed).toBe(true);

        return {
          ...issue,
          assignee: {
            userId: CAPTAIN_B,
            kind: "agent",
            rank: "captain",
            fleetId: "fleet",
          },
        };
      },
    },
    requests: {
      async hasCapacity() {
        probed = true;

        return true;
      },
      async ask() {
        asked = true;

        return true;
      },
    },
    ledger,
    reminderMs: 4 * HOUR,
    captainIntervalMs: HOUR / 12,
    log: pino({ level: "silent" }),
  });

  try {
    await work.poll([captain], signal);
    expect(
      ledger.lastAssignmentRequest(issue.id, captain.userId),
    ).toBeUndefined();
    expect(asked).toBe(false);
  } finally {
    ledger.close();
  }
});

test("a stalled capacity check leaves other captains and Ready for agents answers free to proceed", async () => {
  const f = await fixture();
  f.api.add({
    id: "slow",
    identifier: "PRJ-1",
    assigneeId: CAPTAIN_A,
    stateType: "backlog",
  });
  f.api.add({
    id: "ready",
    identifier: "PRJ-2",
    assigneeId: CAPTAIN_B,
    stateType: "unstarted",
  });
  f.api.add({ id: "offer", identifier: "PRJ-3", readyForAgents: true });
  const slow = Promise.withResolvers<boolean>();
  const sent = Promise.withResolvers<string>();

  const work = new AssignedWork({
    escalate: () => true,
    offersEnabled: true,
    api: f.api,
    ledger: f.ledger,
    reminderMs: 4 * HOUR,
    captainIntervalMs: 5 * MINUTE,
    requests: {
      async hasCapacity(target) {
        return target.userId === CAPTAIN_A ? slow.promise : true;
      },
      async ask(_target, ticket) {
        sent.resolve(ticket.identifier);

        return true;
      },
    },
    log: pino({ level: "silent" }),
    now: f.clock.now,
  });

  const dispatcher = f.open(f.ledger, true, work);

  try {
    await dispatcher.step(signal);
    expect(await sent.promise).toBe("PRJ-2");
    await answer({ ...f, dispatcher }, "accept");
    expect(f.api.issues.get("offer")?.assigneeId).toBe(CAPTAIN_A);
  } finally {
    slow.resolve(false);
    await work.drain();
    f.ledger.close();
  }
});

test("a new assignment comes before reminders on an earlier page", async () => {
  const clock = new Clock();
  const ledger = new DispatchLedger(":memory:");
  const old = pending();

  const fresh = pending({
    id: "tracker-2",
    identifier: "EX-2",
    type: "tracker",
  });

  const unreadable = pending({ id: "unreadable", identifier: "EX-4" });
  const oversized = pending({ id: "issue-3", identifier: "EX-3" });
  const asked: string[] = [];
  ledger.recordAssignmentRequest(
    old.id,
    captain.userId,
    old.identifier,
    clock.now() - 5 * HOUR,
  );

  const work = new AssignedWork({
    escalate: () => true,
    offersEnabled: true,
    api: {
      async comment() {},
      async assignedIssues(_accounts, _since, cursor, _signal, filter) {
        if (filter === "closed") {
          return { items: [], next: undefined };
        }

        return cursor
          ? { items: [fresh], next: undefined }
          : { items: [old, unreadable, oversized], next: "next" };
      },
      async issue(id) {
        if (id === unreadable.id) {
          throw new Error("fixture read failure");
        }

        return [old, oversized, fresh].find((candidate) => candidate.id === id);
      },
    },
    ledger,
    reminderMs: 4 * HOUR,
    captainIntervalMs: 5 * MINUTE,
    requests: {
      async hasCapacity() {
        return true;
      },
      async ask(_target, ticket) {
        if (ticket.id === oversized.id) {
          return "skip";
        }

        asked.push(ticket.identifier);

        return true;
      },
    },
    log: pino({ level: "silent" }),
    now: clock.now,
  });

  try {
    await work.poll([captain], signal);
    expect(asked).toEqual([]);
    await work.poll([captain], signal);
    expect(asked).toEqual(["EX-2"]);
    expect(
      ledger.lastAssignmentRequest(oversized.id, captain.userId),
    ).toBeUndefined();
    clock.advance(6 * MINUTE);
    await work.poll([captain], signal);
    await work.poll([captain], signal);
    expect(asked).toEqual(["EX-2", "EX-1"]);
  } finally {
    ledger.close();
  }
});

test("the three-request handoff survives restart, reassignment, and agent Resume until the issue changes", async () => {
  const clock = new Clock();
  const directory = await tempDirectory();
  const path = join(directory, "dispatch.sqlite");
  let ledger = new DispatchLedger(path);
  let ticket = pending();
  let capacity = true;
  let asks = 0;
  const comments: string[] = [];
  const escalations: string[] = [];

  const open = () =>
    new AssignedWork({
      api: {
        async assignedIssues() {
          return { items: [ticket], next: undefined };
        },
        async issue() {
          return ticket;
        },
        async comment(_issue, text) {
          comments.push(text);
        },
      },
      requests: {
        async hasCapacity() {
          return capacity;
        },
        async ask() {
          asks++;

          return true;
        },
      },
      ledger,
      reminderMs: 24 * HOUR,
      captainIntervalMs: 5 * MINUTE,
      offersEnabled: false,
      escalate: ({ identifier }) => {
        escalations.push(identifier);

        return true;
      },
      log: pino({ level: "silent" }),
      now: clock.now,
    });

  try {
    const initial = open();
    await initial.poll([captain], signal);
    clock.advance(24 * HOUR);
    await initial.poll([captain], signal);
    expect(asks).toBe(2);
    ledger.close();
    ledger = new DispatchLedger(path);
    let restarted = open();
    clock.advance(24 * HOUR);
    await restarted.poll([captain], signal);
    expect(asks).toBe(3);
    capacity = false;
    clock.advance(24 * HOUR - 1);
    await restarted.poll([captain], signal);
    expect(comments).toEqual([]);
    clock.advance(1);
    await restarted.poll([captain], signal);
    expect(comments).toEqual([
      expect.stringContaining(
        "No pickup after three requests. Blocker unknown.",
      ),
    ]);
    expect(comments[0]).toContain(
      "when the issue's workflow state changes, a linked blocker or proposal clears, or a fleet operator sends `Resume EX-1` in fleet command.",
    );
    expect(escalations).toEqual([ticket.identifier]);
    clock.advance(24 * HOUR);
    await restarted.poll([captain], signal);
    expect(asks).toBe(3);
    expect(escalations).toHaveLength(1);
    expect(comments).toHaveLength(1);
    ledger.close();
    ledger = new DispatchLedger(path);
    restarted = open();

    ticket = {
      ...ticket,
      assignee: ticket.assignee && { ...ticket.assignee, userId: CAPTAIN_B },
    };
    capacity = true;

    const successor = {
      userId: CAPTAIN_B,
      account: "captain-b",
      name: "captain-b",
    };

    const oldCycle =
      ledger.assignmentRequest(ticket.id, CAPTAIN_A)?.cycle ?? "";

    restarted.control({
      issue: ticket.identifier,
      account: successor.account,
      blocker: "Waiting for approval.",
    });
    await restarted.poll([successor], signal);
    expect(asks).toBe(3);
    expect(ledger.activeAssignmentEscalation(oldCycle)).toBe(false);
    ticket = {
      ...ticket,
      assignee: ticket.assignee && { ...ticket.assignee, userId: CAPTAIN_A },
    };
    restarted.control({
      issue: ticket.identifier,
      blocker: null,
      cycle: oldCycle,
    });
    restarted.control({
      issue: ticket.identifier,
      account: captain.account,
      blocker: null,
    });
    ticket = { ...ticket, version: 2, title: "Edited title" };
    await restarted.poll([captain, successor], signal);
    expect(asks).toBe(3);
    expect(ledger.assignmentRequest(ticket.id, CAPTAIN_A)?.attempts).toBe(3);

    ticket = { ...ticket, stateId: "different-backlog-state" };
    await restarted.poll([captain, successor], signal);
    expect(asks).toBe(4);
    expect(ledger.assignmentRequest(ticket.id, CAPTAIN_A)?.attempts).toBe(1);
  } finally {
    ledger.close();
  }
});

test("only the assignee can report a blocker, and a human can resume it", async () => {
  const clock = new Clock();
  const ledger = new DispatchLedger(":memory:");
  const ticket = pending();
  let asks = 0;
  let available = true;
  let canQueue = false;
  const comments: string[] = [];
  const review = { attempted: 0, queued: 0 };

  const work = new AssignedWork({
    api: {
      async assignedIssues() {
        return { items: [ticket], next: undefined };
      },
      async issue(reference) {
        if (reference === "EX-2") {
          throw new DispatchApiError(403, "Issue is inaccessible");
        }

        return ticket;
      },
      async comment(_issue, text) {
        comments.push(text);
        throw new Error("Comment response lost after recording");
      },
      async hasComment(_issue, receipt) {
        return comments.some((text) => text.endsWith(receipt));
      },
    },
    requests: {
      async hasCapacity() {
        return available;
      },
      async ask() {
        asks++;

        return true;
      },
    },
    ledger,
    reminderMs: 24 * HOUR,
    captainIntervalMs: 5 * MINUTE,
    offersEnabled: false,
    escalate: () => {
      review.attempted++;

      if (canQueue) {
        review.queued++;
      }

      return canQueue;
    },
    log: pino({ level: "silent" }),
    now: clock.now,
  });

  try {
    await work.poll([captain], signal);
    available = false;
    work.control({
      issue: "EX-2",
      account: captain.account,
      blocker: "Wrong issue",
    });
    work.control({
      issue: ticket.identifier,
      account: "different-captain",
      blocker: "wrong sender",
    });
    await work.poll([captain], signal);
    expect(comments).toEqual([]);
    work.control({
      issue: ticket.identifier,
      account: captain.account,
      blocker: "Waiting for approval.",
    });
    await work.poll([captain], signal);
    expect(comments).toEqual([
      expect.stringContaining("Waiting for approval."),
    ]);
    expect(review).toEqual({ attempted: 1, queued: 0 });
    canQueue = true;
    await work.poll([captain], signal);
    expect(review).toEqual({ attempted: 2, queued: 1 });
    expect(comments).toHaveLength(1);
    clock.advance(24 * HOUR);
    available = true;
    await work.poll([captain], signal);
    expect(asks).toBe(1);
    const cycle = ledger.assignmentRequest(ticket.id, CAPTAIN_A)?.cycle;
    work.control({
      issue: ticket.identifier,
      blocker: null,
      account: captain.account,
    });
    work.control({
      issue: ticket.identifier,
      blocker: null,
      human: true,
      cycle: "old-cycle",
    });
    await work.poll([captain], signal);
    expect(asks).toBe(1);

    work.control({
      issue: ticket.identifier,
      blocker: null,
      human: true,
      ...(cycle && { cycle }),
    });
    await work.poll([captain], signal);
    expect(asks).toBe(2);
    expect(ledger.assignmentRequest(ticket.id, captain.userId)?.attempts).toBe(
      1,
    );
  } finally {
    ledger.close();
  }
});

test.each(["blocked relation", "proposed decision"])(
  "assigned work stays quiet during a %s and resumes when it clears",
  async (reason) => {
    const f = await fixture();
    const id = "issue-1";
    f.api.add({
      id,
      identifier: "EX-1",
      assigneeId: CAPTAIN_A,
      blocked: reason === "blocked relation",
    });

    if (reason === "proposed decision") {
      f.api.proposedDecisions.set(id, [
        { status: "proposed", hasChoices: true },
      ]);
    }

    let probes = 0;
    let asks = 0;

    const work = new AssignedWork({
      api: f.api,
      ledger: f.ledger,
      requests: {
        async hasCapacity() {
          probes++;

          return true;
        },
        async ask() {
          asks++;

          return true;
        },
      },
      log: pino({ level: "silent" }),
      now: f.clock.now,
      escalate: () => true,
      reminderMs: 24 * HOUR,
      captainIntervalMs: 5 * MINUTE,
      offersEnabled: false,
    });

    try {
      await work.poll([captain], signal);
      f.clock.advance(4 * HOUR);
      await work.poll([captain], signal);
      expect(probes).toBe(reason === "blocked relation" ? 0 : 1);
      expect(asks).toBe(0);

      // Neither a linked decision answer nor a blocker's completion has to edit this issue.
      const stored = f.api.issues.get(id);

      if (stored) {
        stored.blocked = false;
      }

      f.api.proposedDecisions.delete(id);
      await work.poll([captain], signal);
      expect(asks).toBe(1);
      work.control({
        issue: "EX-1",
        account: captain.account,
        blocker: "Waiting for approval.",
      });
      f.api.proposedDecisions.set(id, [
        { status: "proposed", hasChoices: true },
      ]);
      await work.poll([captain], signal);

      if (reason === "blocked relation") {
        work.control({ issue: "EX-1", blocker: null, human: true });
      }

      f.clock.advance(5 * MINUTE);
      await work.poll([captain], signal);
      expect(asks).toBe(1);
      f.api.proposedDecisions.delete(id);
      await work.poll([captain], signal);
      expect(asks).toBe(2);
    } finally {
      f.ledger.close();
    }
  },
);

test("opening an old assignment ledger preserves the request ladder and old Resume controls have no human authority", async () => {
  const path = join(await tempDirectory(), "dispatch.sqlite");
  const clock = new Clock();
  const old = new Database(path);
  old.run(`
    CREATE TABLE dispatch_assignment_requests (
      issue TEXT PRIMARY KEY, assignee TEXT NOT NULL, cycle TEXT NOT NULL,
      attempts INTEGER NOT NULL, lastAt INTEGER, blocker TEXT,
      commented INTEGER NOT NULL, escalated INTEGER NOT NULL
    );
    CREATE TABLE dispatch_assignment_controls (
      issue TEXT NOT NULL, account TEXT NOT NULL, blocker TEXT,
      receipt TEXT PRIMARY KEY, cycle TEXT
    );
  `);
  old.run("INSERT INTO dispatch_assignment_requests VALUES (?,?,?,?,?,?,?,?)", [
    "issue-1",
    CAPTAIN_A,
    "old-cycle",
    3,
    clock.now(),
    "Waiting for approval.",
    1,
    1,
  ]);
  old.run("INSERT INTO dispatch_assignment_controls VALUES (?,?,?,?,?)", [
    "EX-1",
    "",
    null,
    "old-receipt",
    "old-cycle",
  ]);
  old.close();

  const ledger = new DispatchLedger(path);
  const ticket = pending();
  const unexpected: string[] = [];

  const work = new AssignedWork({
    api: {
      async assignedIssues() {
        return { items: [ticket], next: undefined };
      },
      async issue() {
        return ticket;
      },
      async comment() {
        unexpected.push("comment");
      },
    },
    requests: {
      async hasCapacity() {
        return true;
      },
      async ask() {
        unexpected.push("request");

        return true;
      },
    },
    ledger,
    reminderMs: 4 * HOUR,
    captainIntervalMs: 5 * MINUTE,
    escalate: () => true,
    offersEnabled: false,
    log: pino({ level: "silent" }),
    now: clock.now,
  });

  try {
    clock.advance(24 * HOUR);
    await work.poll([captain], signal);
    expect(unexpected).toEqual([]);
    expect(ledger.assignmentControls()).toEqual([]);
    expect(ledger.assignmentRequest(ticket.id, CAPTAIN_A)).toMatchObject({
      cycle: "old-cycle",
      attempts: 3,
      blocker: "Waiting for approval.",
      commented: 1,
      escalated: 1,
    });
  } finally {
    ledger.close();
  }
});

function requestFixture(
  f: Awaited<ReturnType<typeof fixture>>,
  asks: string[],
) {
  return new AssignedWork({
    api: f.api,
    ledger: f.ledger,
    requests: {
      async hasCapacity() {
        return true;
      },
      async ask(_captain, issue) {
        asks.push(issue.id);

        return true;
      },
    },
    reminderMs: 24 * HOUR,
    captainIntervalMs: 5 * MINUTE,
    offersEnabled: false,
    escalate: () => true,
    log: pino({ level: "silent" }),
    now: f.clock.now,
  });
}

test("a late assignment after the last blocker clears triggers a single handover across a restart", async () => {
  const f = await fixture();
  const asks: string[] = [];
  const work = requestFixture(f, asks);
  f.api.add({ id: "next", identifier: "EX-1", blocked: true });

  try {
    await work.poll([captain], signal);
    f.api.change("next", { blocked: false });
    await work.poll([captain], signal);
    expect(asks).toEqual([]);
    f.api.change("next", { assigneeId: CAPTAIN_A });
    await work.poll([captain], signal);
    expect(asks).toEqual(["next"]);
    f.clock.advance(6 * MINUTE);
    await requestFixture(f, asks).poll([captain], signal);
    expect(asks).toEqual(["next"]);
  } finally {
    f.ledger.close();
  }
});

test("assigned scans reset a ladder on closure and skip per-issue reads for work that is not due", async () => {
  const f = await fixture();
  const asks: string[] = [];
  const work = requestFixture(f, asks);
  f.api.add({ id: "due", identifier: "EX-1", assigneeId: CAPTAIN_A });

  try {
    await work.poll([captain], signal);
    expect(asks).toEqual(["due"]);
    f.clock.advance(6 * MINUTE);
    f.api.calls.length = 0;
    await work.poll([captain], signal);
    expect(
      f.api.calls.filter((call) => /^(?:issue|decisions) /u.test(call)),
    ).toEqual([]);
    f.api.change("due", { stateType: "completed" });
    await work.poll([captain], signal);
    expect(f.ledger.assignmentRequest("due", CAPTAIN_A)?.attempts).toBe(0);
    f.api.change("due", { stateType: "unstarted" });
    await work.poll([captain], signal);
    expect(asks).toEqual(["due", "due"]);
  } finally {
    f.ledger.close();
  }
});

test("assigned wait rechecks rotate within a shared budget even with a failing control", async () => {
  const f = await fixture();
  const asks: string[] = [];
  const work = requestFixture(f, asks);

  const waiterIds = Array.from(
    { length: 25 },
    (_, index) => `wait-${String(index).padStart(2, "0")}`,
  );

  try {
    for (const [index, id] of waiterIds.entries()) {
      f.api.add({
        id,
        identifier: `EX-${index + 10}`,
        assigneeId: CAPTAIN_A,
        blocked: true,
      });
    }

    await work.poll([captain], signal);

    for (const id of waiterIds) {
      f.api.change(id, { blocked: false });
      f.api.proposedDecisions.set(id, [{ status: "proposed" }]);
    }

    f.api.add({ id: "control", identifier: "EX-1", assigneeId: CAPTAIN_A });
    f.api.add({
      id: "other-control",
      identifier: "EX-2",
      assigneeId: CAPTAIN_A,
    });
    f.api.add({ id: "fresh", identifier: "EX-3", assigneeId: CAPTAIN_B });
    f.api.decisionFailures.add("control");
    work.control({
      issue: "EX-1",
      account: captain.account,
      blocker: "First blocker.",
    });
    work.control({
      issue: "EX-2",
      account: captain.account,
      blocker: "Second blocker.",
    });

    const roster = [
      captain,
      { userId: CAPTAIN_B, account: "captain-b", name: "captain-b" },
    ];

    f.api.calls.length = 0;
    await work.poll(roster, signal);
    const first = f.api.calls.filter((call) => call.startsWith("decisions "));
    expect(first.filter((call) => call !== "decisions fresh")).toHaveLength(20);
    expect(first).toContain("decisions control");
    expect(f.api.comments.map(({ issue }) => issue)).toEqual(["other-control"]);
    expect(f.ledger.assignmentControls().map(({ issue }) => issue)).toEqual([
      "EX-1",
    ]);
    expect(asks).toEqual(["fresh"]);
    expect(f.api.calls.some((call) => call.startsWith("issue wait-"))).toBe(
      false,
    );
    f.api.calls.length = 0;
    f.api.decisionFailures.clear();
    await work.poll(roster, signal);
    const second = f.api.calls.filter((call) => call.startsWith("decisions "));
    expect(new Set([...first, ...second])).toEqual(
      new Set([
        ...waiterIds.map((id) => `decisions ${id}`),
        "decisions control",
        "decisions other-control",
        "decisions fresh",
      ]),
    );
    expect(f.ledger.assignmentControls()).toEqual([]);
    expect(f.api.comments.map(({ issue }) => issue)).toEqual([
      "other-control",
      "control",
    ]);
  } finally {
    f.ledger.close();
  }
});

test.each(["assignee", "cycle"] as const)(
  "an accepted bare Resume is scoped to the current %s across a retry",
  async (changed) => {
    const f = await fixture();
    const asks: string[] = [];
    const work = requestFixture(f, asks);

    const successor = {
      userId: CAPTAIN_B,
      name: "captain-b",
      account: "captain-b",
    };

    const roster = [captain, successor];
    f.api.add({ id: "work", identifier: "EX-1", assigneeId: CAPTAIN_A });

    try {
      work.control({
        issue: "EX-1",
        account: captain.account,
        blocker: "First blocker.",
      });
      await work.poll(roster, signal);
      const pause = f.ledger.assignmentRequest("work", CAPTAIN_A);

      if (!pause) {
        throw new Error("Missing initial pause");
      }

      work.control({ issue: "EX-1", blocker: null, human: true });
      expect(f.ledger.assignmentControls()[0]).toMatchObject({
        issue: "work",
        assignee: CAPTAIN_A,
        cycle: pause.cycle,
      });
      f.api.decisionFailures.add("work");
      await work.poll(roster, signal);
      expect(f.ledger.assignmentControls()).toHaveLength(1);
      f.api.decisionFailures.clear();
      const assignee = changed === "assignee" ? CAPTAIN_B : CAPTAIN_A;
      const cycle = changed === "cycle" ? "next-cycle" : pause.cycle;
      const readDecision = f.api.hasHumanDecision.bind(f.api);
      f.api.hasHumanDecision = async (issue) => {
        f.api.hasHumanDecision = readDecision;
        f.api.change("work", { assigneeId: assignee });
        f.ledger.saveAssignmentRequest({
          ...pause,
          assignee,
          cycle,
          blocker: "Later blocker.",
        });

        return readDecision(issue);
      };

      await work.poll(roster, signal);
      expect(f.ledger.assignmentControls()).toEqual([]);
      expect(asks).toEqual([]);
      expect(f.ledger.assignmentRequest("work", assignee)).toMatchObject({
        cycle,
        blocker: "Later blocker.",
      });
    } finally {
      f.ledger.close();
    }
  },
);
