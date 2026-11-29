import { Effect } from "effect";
import {
  type AgentDispatchHost,
  startAgentDispatch,
} from "../coordination/fleet/dispatch/start";
import type { Logger } from "pino";
import type { IncidentMonitoringConfig } from "../config/settings-schema";
import {
  type MonitoringIssue,
  openIncidentMonitoring,
} from "../automation/monitoring";
import { SubspaceApi } from "../coordination/fleet/dispatch/api";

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

      return (issue: MonitoringIssue, writeSignal: AbortSignal) =>
        api.createIdempotentIssue(
          {
            ...issue,
            projectId: target.projectId,
            parentId: parent.id,
          },
          writeSignal,
        );
    });

  return openIncidentMonitoring({
    config: monitoring,
    dataDirectory,
    log: log.child({ incidentMonitoring: monitoring.id }),
    ...transport,
    ...(prepareWrite && { prepareWrite }),
  });
}

export const openFleetAutomation = ({
  dispatch,
  watches,
  supervise,
}: {
  dispatch: AgentDispatchHost;
  watches: readonly IncidentMonitoringConfig[];
  supervise: (
    log: Logger,
    worker: "gateway",
    run: (signal: AbortSignal) => Promise<void>,
  ) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const workers: { key: string; work: Effect.Effect<void> }[] = [];

    const dispatcher = yield* Effect.acquireRelease(
      Effect.sync(() => startAgentDispatch(dispatch)),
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

    for (const watch of watches) {
      const monitor = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startIncidentMonitoring(
            watch,
            dispatch.dataDirectory,
            dispatch.log,
          ).catch(() => {
            throw new Error("Cannot initialise an incident monitoring watch");
          }),
        ),
        (started) => Effect.sync(() => started.close()),
      );

      workers.push({
        key: `incident-monitoring:${watch.id}`,
        work: supervise(dispatch.log, "gateway", (signal) =>
          monitor.run(signal),
        ),
      });
    }

    return workers;
  });
