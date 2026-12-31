import { join } from "node:path";
import { startSubspaceAgents } from "../src/subspace/start";
import {
  ENROLMENT_TOKEN,
  StubApi,
  bearer,
  captain,
  capturedLog,
  enrolled,
  overSocket,
  ownership,
  privateDirectory,
  removeDirectories,
  section,
} from "./subspace-fixture";

export const path = "/stargate/briefing";
export const fleetId = crypto.randomUUID();
export const shipId = crypto.randomUUID();
const root = `/api/v1/fleets/${fleetId}/channel-status`;
const cleanup: (() => unknown)[] = [];

export async function closeFixtures() {
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }

  await removeDirectories();
}

export async function fixture(admiral = false, fleet?: string) {
  const stub = new StubApi();
  cleanup.push(() => stub.stop());
  const socketPath = join(await privateDirectory("sg-"), "a.sock");
  const dataDirectory = await privateDirectory();
  const { log, lines } = capturedLog();
  const name = "officer";

  const config = section(
    stub.url,
    [
      admiral
        ? {
            name,
            rank: "rearAdmiral",
            model: "example",
            registration: "bridge",
            socketPath,
          }
        : captain(name, {
            socketPath,
            statusRegistrations: ["stakeholder", "own-slack"],
          }),
    ],
    { channelStatus: { intervalMinutes: 180, fleet } },
  );

  const actor = {
    kind: "agent",
    fleet: "aurora",
    ship: admiral ? null : "officer-ship",
    agentName: name,
    agentRank: admiral ? "rearAdmiral" : "captain",
    userId: crypto.randomUUID(),
    fleetId,
    shipId: admiral ? null : shipId,
  };

  const state = {
    status: 200,
    identityStatus: 200,
    malformed: false,
    advance: false,
    stall: undefined as Promise<Response> | undefined,
    lookup: undefined as (() => void) | undefined,
    posted: undefined as (() => Promise<Response>) | undefined,
    actions: [] as { id: string }[],
    baseRevision: 1,
    workVersion: "initial",
    audienceVersion: "fixture",
    current: undefined as { generated: boolean } | null | undefined,
    history: [{ headline: "previous" }] as {
      headline?: string;
      generated?: boolean;
    }[],
  };

  const sent: string[] = [];
  stub.handler = (request) => {
    if (request.path === "/api/v1/agents/enrol") {
      return enrolled(request);
    }

    if (!bearer(request)) {
      return new Response(null, { status: 401 });
    }

    if (request.path === "/api/v1/me") {
      state.lookup?.();

      return (
        state.stall ?? Response.json(actor, { status: state.identityStatus })
      );
    }

    if (request.path === (admiral ? root : root + "?shipId=" + shipId)) {
      return Response.json({
        baseRevision: state.baseRevision,
        workVersion: state.workVersion,
        audienceVersion: state.audienceVersion,
        confirmed: false,
        current: state.current,
        history: state.history,
        issueReferences: [],
        actions: state.actions,
      });
    }

    if (request.path === root + "/reconcile" && request.method === "POST") {
      sent.push(request.body);

      if (state.posted) {
        return state.posted();
      }

      if (state.status !== 200) {
        return new Response(null, { status: state.status });
      }

      if (state.advance) {
        state.baseRevision++;
        state.workVersion = "next-" + state.baseRevision;
      }

      return Response.json({
        baseRevision: state.baseRevision,
        workVersion: state.workVersion,
        audienceVersion: state.audienceVersion,
        revision: 1,
        changed: false,
        nextDueAt: state.malformed ? "bad" : null,
      });
    }

    return new Response(null, { status: 404 });
  };

  const start = async () => {
    const runtime = await startSubspaceAgents({
      config,
      log,
      dataDirectory,
      ownership,
      env: { SUBSPACE_ENROLMENT: ENROLMENT_TOKEN },
      irc: [{ id: "bridge", account: name }],
    });

    cleanup.push(() => runtime.close());

    return runtime;
  };

  const runtime = await start();

  return {
    runtime,
    start,
    state,
    sent,
    actor,
    get briefingRequests() {
      return stub.requests.filter(
        ({ path }) => path === "/api/v1/me" || path.startsWith(root),
      );
    },
    lines,
    socketPath,
    file: join(dataDirectory, "subspace-agents", name + ".briefing.json"),
    read: () => overSocket(socketPath, "GET", path),
    write: (body: unknown) =>
      overSocket(socketPath, "POST", path, {}, JSON.stringify(body)),
  };
}

export const draft = {
  workVersion: "initial",
  audienceVersion: "fixture",
  baseRevision: 1,
  headline: "Ready for review",
  body: "Two changes passed.",
  nextStep: "Publish on approval.",
  confirmed: true,
  issueReferences: [],
  actions: [
    {
      id: crypto.randomUUID(),
      kind: "approval",
      assigneeId: crypto.randomUUID(),
      reference: "channel",
      title: "Approve this plan",
    },
  ],
};
