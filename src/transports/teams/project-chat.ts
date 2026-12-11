import {
  ProjectChatAccess,
  type ProjectChatMessage,
  type ProjectConversation,
  isExplicitProjectCommand,
  projectQuestionNotSent,
} from "../../gateway/project-chat";
import { TeamsProjectFiles } from "./project-files";
import type { TeamsConfig } from "../../config";
import type { Store } from "../../gateway/store";
import type { TeamsActivity } from "./activity";
import {
  type ConnectorClient,
  type OutgoingActivity,
  isDefiniteRefusal,
} from "./connector";
import { RetryTeamsActivity } from "./http";
import {
  conversationAccess,
  deniedTeamsUser,
  extractText,
  hasBotMention,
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
  generate?: ProjectConversation["generate"],
) {
  if (config.projectChatAccess) {
    store.projectChat.namespaceReserved(teamsChatScope(config), true);
  }

  const conversations = new Map<string, TeamsProjectFiles | null>();

  for (const route of config.projectChatAccess?.routes ?? []) {
    store.projectChat.conversation(
      teamsChatScope(config),
      route.conversation,
      true,
    );

    if (route.conversational) {
      if (!generate) {
        throw new Error(
          "Conversational project chat requires a tool-free generation backend",
        );
      }

      conversations.set(
        route.conversation,
        route.teamsFiles ? new TeamsProjectFiles(route.teamsFiles) : null,
      );
    }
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
      ...(generate &&
        conversations.has(activity.conversation.id) && {
          conversation: {
            generate,
            files: conversations.get(activity.conversation.id) ?? undefined,
          },
        }),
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
  conversation?: {
    generate: ProjectConversation["generate"];
    files: TeamsProjectFiles | undefined;
  };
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

    const reserved = store.projectChat.conversation(scope, conversationId);

    return reserved ||
      (isExplicitProjectCommand(extractText(activity)) &&
        store.projectChat.namespaceReserved(scope))
      ? true
      : undefined;
  }

  const shared = access.isSharedTeams(conversationId);
  const conversationKind = shared ? "groupChat" : "personal";
  const actorId = verifiedTeamsHuman(config, activity);

  if (
    !actorId ||
    activity.conversation.conversationType !== conversationKind ||
    (shared && (!activity.from.id || !hasBotMention(activity))) ||
    deniedTeamsUser(config, actorId) ||
    !conversationAccess(config, conversationId, !shared) ||
    store.projectChat.finished(scope, eventId)
  ) {
    return true;
  }

  const quote = quotedReplies(activity.text, activity.entities);
  const text = extractText({ ...activity, text: quote.body });
  const sourceAt = Date.parse(activity.timestamp ?? "");

  const replyTo = shared
    ? undefined
    : (activity.replyToId ?? quote.verifiedReference);

  if ((!shared && !text) || !Number.isSafeInteger(sourceAt)) {
    return true;
  }

  const request: ProjectChatMessage = {
    appId,
    tenantId,
    conversationId,
    conversationKind,
    actorId,
    eventId,
    sourceAt,
    text,
    ...(replyTo && { replyTo }),
  };

  if (!store.projectChat.remember(scope, request)) {
    return true;
  }

  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(input.conversation ? 45_000 : 6000),
  ]);

  const files = input.conversation?.files;

  const conversation = input.conversation && {
    generate: input.conversation.generate,
    ...(files && {
      files: (readSignal: AbortSignal) =>
        files.read(activity, actorId, readSignal),
    }),
  };

  const outgoing = (text: string, replyToId?: string): OutgoingActivity => ({
    type: "message",
    text,
    textFormat: "plain",
    ...(shared
      ? {
          recipient: { id: activity.from.id, role: "user" },
          entities: [{ type: "activityTreatment", treatment: "targeted" }],
        }
      : replyToId && { replyToId }),
  });

  const question = await access.requestedQuestion(
    request,
    deadline,
    async (text, sendSignal) => {
      try {
        const sent = await connector.sendToConversation(
          activity.serviceUrl,
          conversationId,
          outgoing(text),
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
      conversation,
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
        outgoing(response, activity.id),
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
