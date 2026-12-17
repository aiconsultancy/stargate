import { describe, expect, test } from "bun:test";
import { sourceLine } from "../src/backends/backend";
import {
  MAX_FLOW_CHILD_DEPTH,
  canonicalJobThread,
  correlateSessionFlow,
  parseSessionFlowAge,
  parseSourceLineThread,
} from "../src/observability/dashboard/api/v1/session-flow/correlate";
import type {
  SessionFlowAgentInput,
  SessionFlowChildSession,
  SessionFlowCrewMemberInput,
  SessionFlowCrewTaskInput,
  SessionFlowDispatchInput,
  SessionFlowJobInput,
} from "../src/observability/dashboard/api/v1/session-flow/types";

describe("Session Flow canonical thread parsing", () => {
  test("extracts IRC +draft/reply, Slack thread_ts, and Teams replyToId thread roots", () => {
    expect(
      canonicalJobThread({
        transport: "irc",
        channel: "#fleet-ops",
        ircRequestChannel: "#bridge",
        thread: "msg_reply_99",
        replyParent: "msg_root_14",
      }),
    ).toEqual({
      id: "irc:#bridge:msg_root_14",
      transport: "irc",
      channel: "#bridge",
      rootId: "msg_root_14",
    });

    expect(
      canonicalJobThread({
        transport: "slack",
        channel: "C08OPS",
        ircRequestChannel: null,
        thread: "1734391200.001100",
        replyParent: "ignored_for_slack",
      }),
    ).toEqual({
      id: "slack:C08OPS:1734391200.001100",
      transport: "slack",
      channel: "C08OPS",
      rootId: "1734391200.001100",
    });

    expect(
      canonicalJobThread({
        transport: "teams",
        channel: "19:desktop@thread.tacv2",
        ircRequestChannel: null,
        thread: "1734220800009",
        replyParent: "1734220800001",
      }),
    ).toEqual({
      id: "teams:19:desktop@thread.tacv2:1734220800001",
      transport: "teams",
      channel: "19:desktop@thread.tacv2",
      rootId: "1734220800001",
    });
  });

  test("round-trips Teams and IRC replyParent through sourceLine and parseSourceLineThread", () => {
    const teamsPrompt = `${sourceLine({
      source: {
        transport: "teams",
        channel: "19:desktop@thread.tacv2",
        thread: "1734220800009",
        message: "1734220800009",
        replyParent: "1734220800001",
        user: "aad-user-1",
      },
    })}\n\nAudit the hairlines.`;

    expect(teamsPrompt).toContain(";r=1734220800001");
    expect(parseSourceLineThread(teamsPrompt)).toEqual({
      id: "teams:19:desktop@thread.tacv2:1734220800001",
      transport: "teams",
      channel: "19:desktop@thread.tacv2",
      rootId: "1734220800001",
    });

    const ircPrompt = `${sourceLine({
      source: {
        transport: "irc",
        channel: "#bridge",
        thread: "msg_reply_99",
        message: "msg_reply_99",
        replyParent: "msg_root_14",
        user: "operator",
      },
    })}\n\nCheck WAL reads.`;

    expect(parseSourceLineThread(ircPrompt)).toEqual({
      id: "irc:#bridge:msg_root_14",
      transport: "irc",
      channel: "#bridge",
      rootId: "msg_root_14",
    });
  });

  test("validates age filter query values", () => {
    expect(parseSessionFlowAge(null)).toBe("24h");
    expect(parseSessionFlowAge("")).toBe("24h");
    expect(parseSessionFlowAge("1h")).toBe("1h");
    expect(parseSessionFlowAge("6h")).toBe("6h");
    expect(parseSessionFlowAge("24h")).toBe("24h");
    expect(parseSessionFlowAge("7d")).toBe("7d");
    expect(parseSessionFlowAge("ALL")).toBe("all");
    expect(parseSessionFlowAge("30d")).toBeUndefined();
  });
});

describe("Session Flow graph and thread correlator", () => {
  const now = 1_750_000_000_000;

  const baseAgents: SessionFlowAgentInput[] = [
    {
      id: "admiral",
      botKey: "irc:admiral",
      name: "Rear Admiral Vega",
      shipName: "Aurora Fleet",
      role: "rear_admiral",
      transport: "irc",
      backend: "opencode",
      model: "anthropic/claude-opus-4-6",
      sessionId: "ses_admiral",
      status: "streaming",
      summary: "irc · Streaming",
      createdAt: now - 3_600_000,
      updatedAt: now - 5000,
      streamSupported: true,
    },
    {
      id: "lyra",
      botKey: "irc:lyra",
      name: "Captain Lyra",
      shipName: "Starlight Desktop",
      role: "captain",
      transport: "irc",
      backend: "opencode",
      model: "anthropic/claude-opus-4-6",
      sessionId: "ses_lyra",
      status: "streaming",
      summary: "subspace-desktop",
      createdAt: now - 3_600_000,
      updatedAt: now - 4000,
      streamSupported: true,
    },
  ];

  const baseCrew: SessionFlowCrewMemberInput[] = [
    {
      agentId: "lyra",
      shipName: "Starlight Desktop",
      member: "talia",
      name: "Talia",
      backend: "opencode",
      model: "anthropic/claude-sonnet-4-6",
      sessionId: "ses_talia",
      status: "streaming",
      summary: "Render inline sub-agent & sub-session nodes",
      createdAt: now - 3_600_000,
      updatedAt: now - 2000,
      streamSupported: true,
    },
  ];

  test("correlates Rear Admiral -> Captain -> Crew -> Sub-agent -> Nested Sub-session in one IRC thread", async () => {
    const jobs: SessionFlowJobInput[] = [
      {
        id: 1,
        eventId: "irc:#bridge:msg_root_14",
        botKey: "irc:admiral",
        agentId: "admiral",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_root_14",
        replyParent: null,
        user: "operator",
        status: "running",
        failure: null,
        input: "in_admiral_1",
        pinnedSession: "ses_admiral",
        sessionId: "ses_admiral",
        received: now - 120_000,
        progressAt: now - 10_000,
        snippet: "Build Session Flow graph and sidebar transcript",
      },
      {
        id: 2,
        eventId: "irc:#bridge:msg_dispatch_22",
        botKey: "irc:lyra",
        agentId: "lyra",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_dispatch_22",
        replyParent: null,
        user: "admiral",
        status: "running",
        failure: null,
        input: "in_lyra_1",
        pinnedSession: "ses_lyra",
        sessionId: "ses_lyra",
        received: now - 90_000,
        progressAt: now - 5000,
        snippet: "[fleet_dispatch] Implement Session Flow",
      },
    ];

    const dispatches: SessionFlowDispatchInput[] = [
      {
        dispatchID: "a".repeat(64),
        ownerSessionID: "ses_admiral",
        origin: {
          botKey: "irc:admiral",
          eventId: "irc:#bridge:msg_root_14",
          sessionID: "ses_admiral",
          inputID: "in_admiral_1",
        },
        target: {
          id: "lyra",
          account: "lyra",
          channel: "#bridge",
          sessionID: "ses_lyra",
        },
        sourceReference: "src_1",
        senderAccount: "admiral",
        targetBotKey: "irc:lyra",
        targetEvent: "irc:#bridge:msg_dispatch_22",
        targetAccount: "lyra",
        targetInput: "in_lyra_1",
        outcome: null,
        receivedAt: now - 90_000,
      },
    ];

    const crewTasks: SessionFlowCrewTaskInput[] = [
      {
        agentId: "lyra",
        taskID: "task_409",
        member: "talia",
        project: null,
        workerSessionID: "ses_talia",
        originCaptainID: "ses_lyra",
        originInputID: "in_lyra_1",
        status: "running",
        inputIDs: ["in_talia_1"],
      },
    ];

    const childrenByParent: Record<string, SessionFlowChildSession[]> = {
      ses_talia: [
        {
          id: "ses_sub_audit",
          parentID: "ses_talia",
          title: "Card Contrast Audit",
          createdAt: now - 60_000,
          updatedAt: now - 10_000,
        },
      ],
      ses_sub_audit: [
        {
          id: "ses_nested_check",
          parentID: "ses_sub_audit",
          title: "Token Contrast Diff",
          createdAt: now - 40_000,
          updatedAt: now - 2000,
          active: true,
        },
      ],
    };

    const flow = await correlateSessionFlow({
      fleetName: "Aurora",
      age: "24h",
      now,
      agents: baseAgents,
      crew: baseCrew,
      crewTasks,
      jobs,
      dispatches,
      readChildren: async (_agentId, parentID) =>
        childrenByParent[parentID] ?? [],
      signal: new AbortController().signal,
    });

    // Verify hierarchy & distinct subagent vs subsession roles.
    const talia = flow.sessions.find((node) => node.id === "ses_talia");
    expect(talia?.children).toHaveLength(1);
    expect(talia?.children[0]?.role).toBe("subagent");
    expect(talia?.children[0]?.depth).toBe(1);
    expect(talia?.children[0]?.children).toHaveLength(1);
    expect(talia?.children[0]?.children[0]?.role).toBe("subsession");
    expect(talia?.children[0]?.children[0]?.depth).toBe(2);

    // Verify all 5 nodes and 4 directed edges correlated into 1 thread.
    expect(flow.threads).toHaveLength(1);
    const [thread] = flow.threads;
    expect(thread?.id).toBe("irc:#bridge:msg_root_14");
    expect(thread?.participantIds.toSorted()).toEqual([
      "ses_admiral",
      "ses_lyra",
      "ses_nested_check",
      "ses_sub_audit",
      "ses_talia",
    ]);
    expect(thread?.edges).toHaveLength(4);
    expect(
      thread?.edges.map(
        (edge) => `${edge.source}->${edge.target}:${edge.kind}`,
      ),
    ).toEqual([
      "ses_admiral->ses_lyra:dispatch",
      "ses_lyra->ses_talia:task",
      "ses_talia->ses_sub_audit:subagent",
      "ses_sub_audit->ses_nested_check:subsession",
    ]);
  });

  test("keeps multiple threads separate on the same long-running pinned officer session and respects age filter", async () => {
    const jobs: SessionFlowJobInput[] = [
      {
        id: 1,
        eventId: "irc:#bridge:msg_old_root",
        botKey: "irc:admiral",
        agentId: "admiral",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_old_root",
        replyParent: null,
        user: "operator",
        status: "done",
        failure: null,
        input: "in_old",
        pinnedSession: "ses_admiral",
        sessionId: "ses_admiral",
        received: now - 3 * 3_600_000,
        progressAt: now - 3 * 3_600_000,
        snippet: "Old settled thread",
      },
      {
        id: 2,
        eventId: "irc:#bridge:msg_new_root",
        botKey: "irc:admiral",
        agentId: "admiral",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_new_root",
        replyParent: null,
        user: "operator",
        status: "done",
        failure: null,
        input: "in_new_1",
        pinnedSession: "ses_admiral",
        sessionId: "ses_admiral",
        received: now - 20 * 60_000,
        progressAt: now - 20 * 60_000,
        snippet: "Recent thread root",
      },
      {
        id: 3,
        eventId: "irc:#bridge:msg_new_reply",
        botKey: "irc:admiral",
        agentId: "admiral",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_new_reply",
        replyParent: "msg_new_root",
        user: "operator",
        status: "done",
        failure: null,
        input: "in_new_2",
        pinnedSession: "ses_admiral",
        sessionId: "ses_admiral",
        received: now - 10 * 60_000,
        progressAt: now - 10 * 60_000,
        snippet: "Follow-up reply in recent thread",
      },
    ];

    const lastHour = await correlateSessionFlow({
      fleetName: "Aurora",
      age: "1h",
      now,
      agents: baseAgents,
      crew: [],
      crewTasks: [],
      jobs,
      dispatches: [],
      signal: new AbortController().signal,
    });

    expect(lastHour.threads.map((thread) => thread.id)).toEqual([
      "irc:#bridge:msg_new_root",
    ]);

    const sixHours = await correlateSessionFlow({
      fleetName: "Aurora",
      age: "6h",
      now,
      agents: baseAgents,
      crew: [],
      crewTasks: [],
      jobs,
      dispatches: [],
      signal: new AbortController().signal,
    });

    expect(sixHours.threads.map((thread) => thread.id)).toEqual([
      "irc:#bridge:msg_new_root",
      "irc:#bridge:msg_old_root",
    ]);
  });

  test("bounds recursive sub-session depth and ignores cycles", async () => {
    const captain = baseAgents[1];

    if (!captain) {
      throw new Error("Captain fixture missing");
    }

    const flow = await correlateSessionFlow({
      fleetName: "Aurora",
      age: "all",
      now,
      agents: [captain],
      crew: [],
      crewTasks: [],
      jobs: [],
      dispatches: [],
      readChildren: async (_agentId, parentID) => {
        if (parentID === "ses_lyra") {
          return [{ id: "d1", parentID: "ses_lyra", title: "Depth 1" }];
        }

        if (parentID === "d1") {
          return [
            { id: "d2", parentID: "d1", title: "Depth 2" },
            { id: "ses_lyra", parentID: "d1", title: "Cycle back to root" },
          ];
        }

        if (parentID === "d2") {
          return [{ id: "d3", parentID: "d2", title: "Depth 3" }];
        }

        if (parentID === "d3") {
          return [{ id: "d4", parentID: "d3", title: "Depth 4" }];
        }

        if (parentID === "d4") {
          return [{ id: "d5", parentID: "d4", title: "Depth 5 too deep" }];
        }

        return [];
      },
      signal: new AbortController().signal,
    });

    let current = flow.sessions[0];
    let maxDepth = 0;

    while (current && current.children.length > 0) {
      current = current.children[0];
      maxDepth = current?.depth ?? maxDepth;
    }

    expect(maxDepth).toBe(MAX_FLOW_CHILD_DEPTH);
    expect(current?.id).toBe("d4");
    expect(current?.children).toEqual([]);
  });

  test("correlates multi-hop dispatches even when dispatch rows arrive newest-first", async () => {
    const orion: SessionFlowAgentInput = {
      id: "orion",
      botKey: "irc:orion",
      name: "Captain Orion",
      shipName: "Horizon Relay",
      role: "captain",
      transport: "irc",
      backend: "opencode",
      model: "anthropic/claude-opus-4-6",
      sessionId: "ses_orion",
      status: "streaming",
      summary: "stargate-relay",
      createdAt: now - 3_600_000,
      updatedAt: now - 1000,
      streamSupported: true,
    };

    const jobs: SessionFlowJobInput[] = [
      {
        id: 1,
        eventId: "irc:#bridge:msg_chain_root",
        botKey: "irc:admiral",
        agentId: "admiral",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_chain_root",
        replyParent: null,
        user: "operator",
        status: "running",
        failure: null,
        input: "in_chain_1",
        pinnedSession: "ses_admiral",
        sessionId: "ses_admiral",
        received: now - 60_000,
        progressAt: now - 5000,
        snippet: "Coordinate Lyra and Orion",
      },
      {
        id: 2,
        eventId: "irc:#bridge:msg_hop_1",
        botKey: "irc:lyra",
        agentId: "lyra",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_hop_1",
        replyParent: null,
        user: "admiral",
        status: "running",
        failure: null,
        input: "in_hop_1",
        pinnedSession: "ses_lyra",
        sessionId: "ses_lyra",
        received: now - 45_000,
        progressAt: now - 4000,
        snippet: "[fleet_dispatch] Delegate to Orion",
      },
      {
        id: 3,
        eventId: "irc:#bridge:msg_hop_2",
        botKey: "irc:orion",
        agentId: "orion",
        transport: "irc",
        channel: "#bridge",
        ircRequestChannel: "#bridge",
        thread: "msg_hop_2",
        replyParent: null,
        user: "lyra",
        status: "running",
        failure: null,
        input: "in_hop_2",
        pinnedSession: "ses_orion",
        sessionId: "ses_orion",
        received: now - 30_000,
        progressAt: now - 3000,
        snippet: "[fleet_dispatch] Verify relay",
      },
    ];

    // Newest-first (matching FleetLedger.recent ordering): hop 2 precedes hop 1.
    const dispatches: SessionFlowDispatchInput[] = [
      {
        dispatchID: "b".repeat(64),
        ownerSessionID: "ses_lyra",
        origin: {
          botKey: "irc:lyra",
          eventId: "irc:#bridge:msg_hop_1",
          sessionID: "ses_lyra",
          inputID: "in_hop_1",
        },
        target: {
          id: "orion",
          account: "orion",
          channel: "#bridge",
          sessionID: "ses_orion",
        },
        sourceReference: "src_hop_2",
        senderAccount: "lyra",
        targetBotKey: "irc:orion",
        targetEvent: "irc:#bridge:msg_hop_2",
        targetAccount: "orion",
        targetInput: "in_hop_2",
        outcome: null,
        receivedAt: now - 30_000,
      },
      {
        dispatchID: "a".repeat(64),
        ownerSessionID: "ses_admiral",
        origin: {
          botKey: "irc:admiral",
          eventId: "irc:#bridge:msg_chain_root",
          sessionID: "ses_admiral",
          inputID: "in_chain_1",
        },
        target: {
          id: "lyra",
          account: "lyra",
          channel: "#bridge",
          sessionID: "ses_lyra",
        },
        sourceReference: "src_hop_1",
        senderAccount: "admiral",
        targetBotKey: "irc:lyra",
        targetEvent: "irc:#bridge:msg_hop_1",
        targetAccount: "lyra",
        targetInput: "in_hop_1",
        outcome: null,
        receivedAt: now - 45_000,
      },
    ];

    const flow = await correlateSessionFlow({
      fleetName: "Aurora",
      age: "24h",
      now,
      agents: [...baseAgents, orion],
      crew: [],
      crewTasks: [],
      jobs,
      dispatches,
      signal: new AbortController().signal,
    });

    expect(flow.threads).toHaveLength(1);
    const [thread] = flow.threads;
    expect(thread?.id).toBe("irc:#bridge:msg_chain_root");
    expect(thread?.participantIds.toSorted()).toEqual([
      "ses_admiral",
      "ses_lyra",
      "ses_orion",
    ]);
    expect(
      thread?.edges.map((edge) => `${edge.source}->${edge.target}`),
    ).toEqual(["ses_admiral->ses_lyra", "ses_lyra->ses_orion"]);
  });
});
