import {
  ProjectChatAccess,
  isExplicitProjectCommand,
  projectQuestionNotSent,
} from "../../gateway/project-chat";
import type { TeamsConfig } from "../../config";
import type { Store } from "../../gateway/store";
import type { TeamsActivity } from "./activity";
import { type ConnectorClient, isDefiniteRefusal } from "./connector";
import { RetryTeamsActivity } from "./http";
import {
  conversationAccess,
  extractText,
  quotedReplies,
  verifiedTeamsHuman,
} from "./teams";

function teamsChatScope(config: TeamsConfig) {
  return JSON.stringify([
    "teams",
    config.botClientId.toLowerCase(),
    config.tenantId.toLowerCase(),
  ]);
}

export function teamsProjectChat(
  config: TeamsConfig,
  store: Store,
  connector: () => Pick<ConnectorClient, "sendToConversation">,
  log: (message: string) => void,
) {
  if (config.projectChatAccess) {
    store.projectChat.namespaceReserved(teamsChatScope(config), true);
  }

  for (const route of config.projectChatAccess?.routes ?? []) {
    store.projectChat.conversation(
      teamsChatScope(config),
      route.conversation,
      true,
    );
  }

  const access =
    config.projectChatAccess && new ProjectChatAccess(config.projectChatAccess);

  return (activity: TeamsActivity, signal: AbortSignal) =>
    receiveTeamsProjectChat({
      access,
      activity,
      config,
      connector: connector(),
      store,
      signal,
      log,
    });
}

async function receiveTeamsProjectChat(input: {
  access: ProjectChatAccess | undefined;
  activity: TeamsActivity;
  config: TeamsConfig;
  connector: Pick<ConnectorClient, "sendToConversation">;
  store: Store;
  signal: AbortSignal;
  log: (message: string) => void;
}) {
  const { access, activity, config, connector, store, signal, log } = input;

  const conversationId = activity.conversation.id;
  const eventId = `${conversationId}:${activity.id}`;
  const appId = config.botClientId.toLowerCase();
  const tenantId = config.tenantId.toLowerCase();
  const scope = teamsChatScope(config);

  if (!access?.has(conversationId)) {
    // Project-only registrations have no ordinary admissions. The fallback can
    // Send a fixed refusal to verified mentions in an unbound conversation.
    if (config.access.projectOnly) {
      return;
    }

    const reserved =
      store.projectChat.conversation(scope, conversationId) ||
      store.projectChat.event(scope, eventId);

    return reserved ||
      (isExplicitProjectCommand(extractText(activity)) &&
        store.projectChat.namespaceReserved(scope))
      ? true
      : undefined;
  }

  const actorId = verifiedTeamsHuman(config, activity);
  store.projectChat.event(scope, eventId, true);

  if (
    !actorId ||
    activity.conversation.conversationType !== "personal" ||
    config.access.deniedUsers.some((id) => id.toLowerCase() === actorId) ||
    !conversationAccess(config, conversationId, true) ||
    store.projectChat.finished(scope, eventId)
  ) {
    return true;
  }

  const quote = quotedReplies(activity.text, activity.entities);
  const text = extractText({ ...activity, text: quote.body });
  const sourceAt = Date.parse(activity.timestamp ?? "");
  const replyTo = activity.replyToId ?? quote.verifiedReference;

  if (!text || !Number.isSafeInteger(sourceAt)) {
    return true;
  }

  const request = {
    appId,
    tenantId,
    conversationId,
    conversationKind: "personal" as const,
    actorId,
    eventId,
    sourceAt,
    text,
    ...(replyTo && { replyTo }),
  };

  if (!store.projectChat.remember(scope, request)) {
    return true;
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(6000)]);

  const question = await access.requestedQuestion(
    request,
    deadline,
    async (text, sendSignal) => {
      try {
        const sent = await connector.sendToConversation(
          activity.serviceUrl,
          conversationId,
          { type: "message", text, textFormat: "plain" },
          { signal: sendSignal, retryServerErrors: false },
        );

        if (!sent.id) {
          throw new Error(
            "Teams did not confirm the project question message ID",
          );
        }

        return sent.id;
      } catch (error) {
        if (isDefiniteRefusal(error)) {
          throw projectQuestionNotSent;
        }

        throw error;
      }
    },
    store.projectChat.questionRecovery(scope, conversationId),
  );

  if (question === true) {
    store.projectChat.finish(scope, eventId);

    return true;
  }

  const response =
    question ??
    (await access.respond(
      request,
      deadline,
      store.projectChat.recovery(scope, eventId),
    ));

  if (response === undefined) {
    throw new RetryTeamsActivity(
      "Teams project chat original is still pending",
    );
  }

  if (!signal.aborted && store.projectChat.claimReply(scope, eventId)) {
    try {
      await connector.sendToConversation(
        activity.serviceUrl,
        conversationId,
        {
          type: "message",
          text: response,
          textFormat: "plain",
          replyToId: activity.id,
        },
        { signal, retryServerErrors: false },
      );
      store.projectChat.finish(scope, eventId);
    } catch (error) {
      if (isDefiniteRefusal(error)) {
        store.projectChat.releaseReply(scope, eventId);
        throw new RetryTeamsActivity(
          "Teams project reply was refused and can be retried",
        );
      }

      log("Teams project chat reply delivery was not confirmed");
    }
  }

  return true;
}
