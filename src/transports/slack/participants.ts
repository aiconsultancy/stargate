import { participantBackend } from "../../backends/opencode/config";
import type { BotConfig } from "../../config";
import type { TransportDelivery } from "../../gateway/ports";
import { isAllowedChannel, isAllowedUser } from "../../shared/registration";

/** Separate model sessions and a single optional review-intake operation. */
export function participantRegistration(
  operator: BotConfig,
): BotConfig | undefined {
  const participants = operator.participants;

  if (!participants) {
    return;
  }

  return {
    ...operator,
    id: `${operator.id}:participants`,
    participants: undefined,
    slack: {
      ...operator.slack,
      steerThreadFollowUps: false,
      inboundReactions: false,
    },
    access: {
      users: participants.users,
      deniedUsers: operator.access.deniedUsers,
      channels: participants.channels,
      deniedChannels: operator.access.deniedChannels,
      mentionOnly: false,
    },
    backend: participantBackend(participants.backend, participants.issueIntake),
    captainPost: undefined,
    configPanelEnabled: false,
    crewActivity: { detail: "off" },
    cronjobs: undefined,
    health: undefined,
    pairing: undefined,
    resumeSlackThreads: false,
    slackReadReceipts: false,
    threadContext: true,
    transcription: undefined,
  };
}

export function isDecisionParticipant(
  bot: BotConfig,
  user: string,
  channel: string,
) {
  const participants = bot.participants;

  return (
    participants?.users.includes(user) === true &&
    participants.channels.includes(channel) &&
    !bot.access.deniedUsers.includes("*") &&
    !bot.access.deniedUsers.includes(user) &&
    !bot.access.deniedChannels.includes("*") &&
    !bot.access.deniedChannels.includes(channel) &&
    !isAllowedUser(bot, user) &&
    isAllowedChannel(bot, channel)
  );
}

/** Participant replies can use visible Slack context and send text in the thread. */
export function participantDelivery(
  slack: TransportDelivery,
): TransportDelivery {
  return {
    ...(slack.threadContext && {
      threadContext: slack.threadContext.bind(slack),
    }),
    post: (channel, thread, text, _stopJob, unit) =>
      slack.post(channel, thread, text, undefined, unit),
  };
}
