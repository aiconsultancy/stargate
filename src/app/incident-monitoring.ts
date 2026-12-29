import { Effect } from "effect";
import { channelStatus } from "./channel-status";
import { registerInitialBriefings } from "./fleet-actions";
import type { Config } from "../config/composition";
import {
  type AgentDispatchHost,
  startAgentDispatch,
} from "../coordination/fleet/dispatch/start";
import { startMorningSummary } from "./morning-summary";
import type { MorningSummaryDestination } from "./morning-summary-delivery";
import { assignmentEscalationPrefix } from "../coordination/fleet/fleet-source";
import { issueNoticeGuidance } from "../shared/issue-notice";
import { conversationKey } from "../gateway/routing";
import type { Store } from "../gateway/store";
import type { Logger } from "pino";
import type { IncidentMonitoringConfig } from "../config/settings-schema";
import {
  type MonitoringIssue,
  openIncidentMonitoring,
} from "../automation/monitoring";
import {
  DispatchApiError,
  SubspaceApi,
} from "../coordination/fleet/dispatch/api";

export function startIncidentMonitoring(
  monitoring: IncidentMonitoringConfig,
  dataDirectory: string,
  log: Logger,
  transport?: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv },
) {
  const target =
    monitoring.mode === "observe" ? undefined : monitoring.subspace;

  const api = target && new SubspaceApi({ ...target.api, ...transport });

  const prepareWrite =
    target &&
    api &&
    (async (signal: AbortSignal) => {
      const [identity, fleet, parent] = await Promise.all([
        api.me(signal),
        api.fleet(target.fleet, signal),
        api.issue(target.tracker, signal),
      ]);

      if (
        identity.kind !== "agent" ||
        identity.agentRank !== "rearAdmiral" ||
        identity.fleetId !== fleet.id ||
        parent?.type !== "tracker" ||
        parent.projectId !== target.projectId ||
        parent.archived
      ) {
        throw new Error(
          "Incident monitor requires the configured fleet's rear admiral and an active tracker in the target project",
        );
      }

      if (
        monitoring.mode === "dispatch" &&
        !(await api.fleetProjects(fleet.id, signal)).has(target.projectId)
      ) {
        throw new Error(
          "Incident dispatch requires a project owned by the fleet",
        );
      }

      return {
        parentId: parent.id,
        async submit(issue: MonitoringIssue, writeSignal: AbortSignal) {
          try {
            await api.createIdempotentIssue(
              { ...issue, projectId: target.projectId, parentId: parent.id },
              writeSignal,
            );
          } catch (error) {
            if (
              error instanceof DispatchApiError &&
              (error.status === 400 || error.status === 422)
            ) {
              return error.status;
            }

            throw error;
          }

          return null;
        },
      };
    });

  return openIncidentMonitoring({
    config: monitoring,
    dataDirectory,
    log: log.child({ incidentMonitoring: monitoring.id }),
    ...transport,
    ...(prepareWrite && { prepareWrite }),
  });
}

export function queueAssignmentEscalation(
  dispatch: AgentDispatchHost,
  store: Pick<Store, "enqueue" | "queuedJob">,
): Parameters<typeof startAgentDispatch>[1] {
  return ({
    cycle,
    identifier,
    assignee,
    commented,
    botKey,
    channel,
    account,
  }) => {
    const id = `${assignmentEscalationPrefix}${cycle}`;

    const job = {
      eventId: id,
      botKey,
      conversation: conversationKey(botKey, channel, id),
      channel,
      thread: id,
      user: account,
      text: [
        `Review the stalled assignment for ${identifier}. Stargate paused assignment reminders.`,
        commented
          ? "The reason is in the issue's latest comments."
          : "The dispatcher is still trying to record the reason on the issue.",
        `Read the current issue and its latest comments as evidence. Act only if the issue is still waiting and assigned to user ID ${assignee}.`,
        "Consider helping resolve the blocker or reassigning the issue. Moving it between workflow states restarts requests when it is eligible. Unassigning it or leaving it paused stops requests to this captain.",
        "Only a fleet operator can explicitly resume an unchanged assignment.",
        issueNoticeGuidance,
      ].join("\n"),
    };

    const transport = dispatch.ship(
      dispatch.config?.messaging.registration ?? "",
    )?.registrations[0]?.transport;

    return (
      !!transport?.allowed(account, channel, job) &&
      (store.enqueue(job) || !!store.queuedJob(botKey, id))
    );
  };
}

export const openFleetAutomation = ({
  dispatch,
  store,
  summaryDestination,
  status,
  config: { subspaceAgents: agents, incidentMonitoring: watches = [] },
  supervise,
}: {
  dispatch: AgentDispatchHost;
  store: Store;
  summaryDestination?: MorningSummaryDestination | undefined;
  status: {
    renew?: Parameters<typeof channelStatus>[3];
    statusSocket?: ((registration: string) => string | undefined) | undefined;
  };
  config: Pick<Config, "subspaceAgents" | "incidentMonitoring">;
  supervise: (
    log: Logger,
    worker: "gateway",
    run: Effect.Effect<void> | ((signal: AbortSignal) => Promise<void>),
  ) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const workers: { key: string; work: Effect.Effect<void> }[] = [];

    if (agents?.channelStatus) {
      const log = dispatch.log.child({ channelStatus: true });

      const requestInitialBriefing = status.statusSocket
        ? registerInitialBriefings(store, dispatch, status.statusSocket)
        : undefined;

      workers.push({
        key: "channel-status:reconcile",
        work: supervise(
          log,
          "gateway",
          channelStatus(
            agents,
            dispatch.allowed,
            log,
            status.renew,
            requestInitialBriefing,
          ),
        ),
      });
    }

    const dispatcher = yield* Effect.acquireRelease(
      Effect.sync(() =>
        startAgentDispatch(
          dispatch,
          queueAssignmentEscalation(dispatch, store),
        ),
      ),
      (started) => Effect.sync(() => started?.close()),
    );

    if (dispatcher) {
      workers.push({
        key: dispatcher.key,
        work: supervise(dispatcher.log, "gateway", (signal) =>
          dispatcher.run(signal),
        ),
      });
      dispatcher.log.info("Agent dispatch enabled");
    }

    const summary = startMorningSummary(
      dispatch,
      store,
      Date.now,
      summaryDestination && {
        route: summaryDestination,
        records: store.morningSummaries,
      },
    );

    if (summary) {
      workers.push({
        key: summary.key,
        work: supervise(summary.log, "gateway", (signal) =>
          summary.run(signal),
        ),
      });
    }

    for (const watch of watches) {
      const watchLog = dispatch.log.child({ incidentMonitoring: watch.id });

      const monitor = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startIncidentMonitoring(
            watch,
            dispatch.dataDirectory,
            dispatch.log,
          ).catch(() => {
            watchLog.error(
              "Cannot initialise incident monitoring; restart the gateway after correcting the watch",
            );
          }),
        ),
        (started) => Effect.sync(() => started?.close()),
      );

      if (!monitor) {
        continue;
      }

      workers.push({
        key: `incident-monitoring:${watch.id}`,
        work: supervise(watchLog, "gateway", (signal) => monitor.run(signal)),
      });
    }

    return workers;
  });
