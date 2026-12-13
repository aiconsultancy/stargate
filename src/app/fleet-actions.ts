import { FleetError, type TimerInput } from "../coordination/fleet/protocol";
import type { Store } from "../gateway/store";
import type { TeamsRegistration } from "../transports/teams/registration";
import { type IrcConfig, checkInTarget } from "../config/composition";
import type { IrcBinding } from "./irc-reload";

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
