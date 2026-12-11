import {
  ProjectChatAccess,
  type ProjectChatMessage,
  type ProjectConversation,
  type ProjectQuestionTarget,
  isExplicitProjectCommand,
  projectQuestionNotSent,
} from "../../gateway/project-chat";
import {
  type ProjectChatInput,
  projectChatInstructions,
} from "../../gateway/project-chat-input";
import { ProjectFileOutsideLibrary, TeamsProjectFiles } from "./project-files";
import type { TeamsConfig } from "../../config";
import { fleetInstructions } from "../../coordination/fleet/fleet-policy";
import type { GatewayAccessContext } from "../../gateway/ports";
import type { Store } from "../../gateway/store";
import type { Job } from "../../gateway/store-types";
import type { TeamsActivity } from "./activity";
import {
  type ConnectorClient,
  type OutgoingActivity,
  isDefiniteRefusal,
} from "./connector";
import { RetryTeamsActivity } from "./http";
import { teamsSenderName } from "./message-input";
import {
  conversationAccess,
  deniedTeamsUser,
  extractText,
  hasBotMention,
  hasHumanAuthority,
  listedTeamsUser,
  quotedReplies,
  verifiedTeamsHuman,
} from "./teams";

type AgentRoute = { files: TeamsProjectFiles | undefined };

function projectChatJobAllowed(
  config: TeamsConfig,
  store: Store,
  botKey: string,
  user: string,
  conversation: string,
  job: GatewayAccessContext | undefined,
): boolean | undefined {
  let project = job?.projectChat;

  if (!project && job?.fleet?.kind === "timer") {
    project = store.jobByEvent(botKey, job.fleet.originEvent)?.projectChat;
  } else if (!project && job?.fleet?.kind === "result") {
    project = store.jobByInput(botKey, job.fleet.originInputID)?.projectChat;
  }

  if (project) {
    return (
      project.actorId === user &&
      !deniedTeamsUser(config, user) &&
      config.projectChatAccess?.routes.some(
        (route) =>
          route.conversation === conversation &&
          route.handler === "agent" &&
          route.id === project.routeId &&
          route.generation === project.generation,
      ) === true
    );
  }

  return undefined;
}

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
  botKey: string,
  connector: () => Pick<ConnectorClient, "sendToConversation">,
  log: (message: string) => void,
  generate?: ProjectConversation["generate"],
) {
  if (config.projectChatAccess) {
    store.projectChat.namespaceReserved(teamsChatScope(config), true);
  }

  const conversations = new Map<string, TeamsProjectFiles | null>();
  const agents = new Map<string, AgentRoute>();
  const active = new Set<string>();

  for (const route of config.projectChatAccess?.routes ?? []) {
    store.projectChat.conversation(
      teamsChatScope(config),
      route.conversation,
      true,
    );

    if (route.handler === "agent") {
      agents.set(route.conversation, {
        files: route.teamsFiles && new TeamsProjectFiles(route.teamsFiles),
      });
    } else if (route.conversational) {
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

  return {
    allowed: (user: string, conversation: string, job?: GatewayAccessContext) =>
      projectChatJobAllowed(config, store, botKey, user, conversation, job),
    receive: async (
      activity: TeamsActivity,
      signal: AbortSignal,
      edited = false,
    ) => {
      const id = activity.conversation.id;

      // Edits reach only the agent. Other project chat routes ignore them.
      if (edited && !agents.has(id) && access?.has(id)) {
        return true;
      }

      return receiveTeamsProjectChat({
        access,
        activity,
        edited,
        config,
        connector: connector(),
        store,
        botKey,
        active,
        signal,
        log,
        agent: agents.get(activity.conversation.id),
        ...(generate &&
          conversations.has(activity.conversation.id) && {
            conversation: {
              generate,
              files: conversations.get(activity.conversation.id) ?? undefined,
            },
          }),
      });
    },
  };
}

/**
 * Whether the agent route has already handled this message, as a job or as a
 * refusal or outage reply. That reply answers only the original message: an
 * edit can start work after one, and its job deduplicates it.
 */
function agentHandled(
  input: { store: Store; botKey: string; edited: boolean },
  scope: string,
  eventId: string,
) {
  return (
    input.store.jobByEvent(input.botKey, eventId) !== null ||
    (!input.edited && input.store.projectChat.replyClaimed(scope, eventId))
  );
}

async function receiveTeamsProjectChat(input: {
  access: ProjectChatAccess | undefined;
  activity: TeamsActivity;
  edited: boolean;
  config: TeamsConfig;
  connector: Pick<ConnectorClient, "sendToConversation">;
  store: Store;
  botKey: string;
  active: Set<string>;
  signal: AbortSignal;
  log: (message: string) => void;
  agent: AgentRoute | undefined;
  conversation?: {
    generate: ProjectConversation["generate"];
    files: TeamsProjectFiles | undefined;
  };
}): Promise<true | ProjectChatInput | undefined> {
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
    !conversationAccess(config, conversationId, !shared)
  ) {
    return true;
  }

  const sourceAt = Date.parse(activity.timestamp ?? "");

  if (!Number.isSafeInteger(sourceAt)) {
    return true;
  }

  const target: ProjectQuestionTarget = {
    appId,
    tenantId,
    conversationId,
    conversationKind,
    actorId,
    eventId,
    sourceAt,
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

  const sendReply = async (response: string) => {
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

    return true as const;
  };

  if (input.agent) {
    if (agentHandled(input, scope, eventId)) {
      return true;
    }

    if (input.active.has(eventId)) {
      throw new RetryTeamsActivity(
        "Teams project chat original is still pending",
      );
    }

    input.active.add(eventId);

    try {
      const admission = await access.agentAdmission(
        target,
        AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      );

      if (signal.aborted) {
        throw new RetryTeamsActivity("Teams project chat intake stopped");
      }

      // An edit never receives a refusal or outage reply.
      if (typeof admission === "string") {
        return input.edited || (await sendReply(admission));
      }

      // Graph cannot verify an edited message's files; report them missing.
      const files = await agentProjectFiles(
        input.edited ? undefined : input.agent.files,
        activity,
        actorId,
        signal,
      );

      return {
        ...admission,
        ...files,
        actorId,
        displayName: teamsSenderName(activity),
        admiral:
          listedTeamsUser(config, actorId) &&
          hasHumanAuthority(config, actorId),
      };
    } finally {
      input.active.delete(eventId);
    }
  }

  if (store.projectChat.finished(scope, eventId)) {
    return true;
  }

  const quote = quotedReplies(activity.text, activity.entities);
  const text = extractText({ ...activity, text: quote.body });

  if (!shared && !text) {
    return true;
  }

  const replyTo = shared
    ? undefined
    : (activity.replyToId ?? quote.verifiedReference);

  const request: ProjectChatMessage = {
    ...target,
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

  return sendReply(response);
}

async function agentProjectFiles(
  reader: TeamsProjectFiles | undefined,
  activity: TeamsActivity,
  actorId: string,
  signal: AbortSignal,
) {
  const kinds = new Set(
    (activity.attachments ?? []).map((file) =>
      file.contentType?.split(";", 1)[0]?.trim().toLowerCase(),
    ),
  );

  const uploaded = kinds.has(
    "application/vnd.microsoft.teams.file.download.info",
  );

  // Teams may describe a shared library file only as an <attachment id> marker
  // In the message HTML; the reader takes the files from Graph either way.
  const referenced =
    kinds.has("reference") ||
    [
      activity.text,
      ...(activity.attachments ?? []).map((file) => file.content),
    ].some(
      (part) => typeof part === "string" && part.includes("<attachment id="),
    );

  if (reader && referenced) {
    try {
      const documents = await reader.read(
        activity,
        actorId,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );

      return {
        documents,
        missingLibraryFile: uploaded || documents.length === 0,
      };
    } catch (error) {
      if (signal.aborted) {
        throw new RetryTeamsActivity("Teams project chat intake stopped");
      }

      if (error instanceof ProjectFileOutsideLibrary) {
        return { documents: [], missingLibraryFile: true };
      }
    }
  }

  return { documents: [], missingLibraryFile: uploaded || referenced };
}

export function teamsProjectInstructions(config: TeamsConfig, job: Job) {
  return [
    job.projectChat && projectChatInstructions(job.projectChat),
    config.fleetPolicy && fleetInstructions(config.fleetPolicy),
  ]
    .filter(Boolean)
    .join("\n\n");
}
