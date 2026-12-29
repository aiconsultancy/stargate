import { FleetError, type TimerInput } from "../coordination/fleet/protocol";
import { initialBriefingPrefix } from "../coordination/fleet/fleet-source";
import { conversationKey } from "../gateway/routing";
import type { Store } from "../gateway/store";
import type { TeamsRegistration } from "../transports/teams/registration";
import { type IrcConfig, checkInTarget } from "../config/composition";
import type { IrcBinding } from "./irc-reload";
import type { RequestInitialBriefing } from "./channel-status";
import type { AgentDispatchHost } from "../coordination/fleet/dispatch/start";

export function registerInitialBriefings(
  store: Pick<Store, "admission" | "enqueue">,
  dispatch: Pick<AgentDispatchHost, "irc" | "ship">,
  statusSocket: (registration: string) => string | undefined,
): RequestInitialBriefing {
  const targets = new Map<
    string,
    NonNullable<ReturnType<AgentDispatchHost["ship"]>>
  >();

  for (const { id } of dispatch.irc) {
    const ship = dispatch.ship(id);
    const socket = statusSocket(id);
    const primary = ship?.registrations[0];

    if (socket && ship && primary && !targets.has(socket)) {
      const { fleetChannels, channels } = ship.routingConfig;
      const home = fleetChannels?.home ?? channels[0];

      if (home) {
        store.admission.refreshInitialBriefingRoutes(
          primary.key,
          home,
          primary.account,
          (eventId) => conversationKey(primary.key, home, eventId),
        );
      }

      primary.initialBriefing.enabled = true;
      targets.set(socket, ship);
    }
  }

  return (socket, placement) => {
    const eventId = initialBriefingPrefix + placement;
    const ship = targets.get(socket);
    const primary = ship?.registrations[0];
    const config = ship?.routingConfig;
    const channel = config?.fleetChannels?.home ?? config?.channels[0];

    if (!primary || !channel) {
      return;
    }

    const request = {
      eventId,
      botKey: primary.key,
      conversation: conversationKey(primary.key, channel, eventId),
      channel,
      thread: eventId,
      user: primary.account,
      text: "Publish your initial channel status with the signed briefing procedure. Report current work, outstanding requests and your next step, even if you are idle. Keep this turn to the briefing and do not send a separate chat message.",
      deferDelivery: true,
    };

    store.admission.enqueueInitialBriefing(request, () =>
      store.enqueue(request),
    );
  };
}

export function registerCheckIns(
  store: Store,
  configs: readonly IrcConfig[],
  bindings: Map<string, IrcBinding>,
) {
  function destination(config?: IrcConfig) {
    const primary = config && bindings.get(config.id)?.ship.registrations[0];

    if (
      !primary ||
      config?.backend.type !== "opencode" ||
      !config.backend.sessionID
    ) {
      throw new Error("Check-ins need pinned IRC registrations");
    }

    return {
      key: primary.key,
      account: primary.account,
      pin: config.backend.sessionID,
    };
  }

  for (const captain of configs) {
    if (!captain.checkInRear) {
      continue;
    }

    const rear = checkInTarget(captain, configs);

    if (!captain.fleetChannels || !rear) {
      throw new Error("Missing check-in destination");
    }

    store.ircTimers.register({
      captain: destination(captain),
      rear: destination(rear),
      channel: captain.fleetChannels.command,
    });
  }
}

export function changeTimer(
  store: Store,
  relatedTeams: readonly TeamsRegistration[],
  ircKey: string,
  origin: {
    botKey: string;
    eventId: string;
    inputID: string;
    sessionID: string;
  },
  {
    id,
    input,
    irc,
  }: { id: string; input: TimerInput; irc: boolean | undefined },
) {
  if (irc && origin.botKey === ircKey) {
    return store.ircTimers.change(ircKey, id, input);
  }

  if (irc) {
    throw new FleetError("An IRC timer needs an IRC turn.");
  }

  const team = relatedTeams.find(
    ({ key, config }) => key === origin.botKey && config.followUpTimers,
  );

  const job = team && store.jobByEvent(team.key, origin.eventId);

  if (!job || job.input !== origin.inputID) {
    throw new FleetError("Teams follow-up timer does not own this request.");
  }

  return store.teamsTimers.change(job, origin.sessionID, id, input);
}
