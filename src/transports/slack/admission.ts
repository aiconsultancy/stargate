import type { BotConfig } from "../../config";
import {
  ProjectChatAccess,
  isExplicitProjectCommand,
  projectQuestionNotSent,
} from "../../gateway/project-chat";
import type { Gateway } from "../../gateway/gateway";
import { botSender, isSlackHuman, peerLookupMs } from "../../gateway/peers";
import {
  conversationKey,
  deniedSlackRequest,
  projectChatSlackMessage,
  routeReaction,
} from "../../gateway/routing";
import { chatPermissionDenied } from "../../shared/registration";
import { isDefiniteSlackSendRefusal } from "./slack";

type Admission = (write: () => boolean) => boolean | Promise<boolean>;

type Reaction = NonNullable<ReturnType<typeof routeReaction>>;

type Intake = ReturnType<Gateway["slackIntake"]>;

export function slackAdmissionHandler(
  gateway: Gateway,
  participant: Gateway | undefined,
  open: () => boolean,
) {
  return new SlackAdmission(
    gateway.slackIntake(),
    participant?.slackIntake(),
  ).handler(open);
}

export function slackProjectChatIsReserved(
  store: Intake["store"],
  bot: BotConfig,
  workspace: string,
) {
  const scope = slackProjectChatScope(bot.slack.appId, workspace);

  return (channel: string) => store.projectChat.conversation(scope, channel);
}

function slackProjectChatScope(appId: string | undefined, workspace: string) {
  return JSON.stringify(["slack", appId, workspace]);
}

function textOnly(body: unknown) {
  if (
    typeof body !== "object" ||
    !body ||
    !("event" in body) ||
    typeof body.event !== "object" ||
    !body.event ||
    !("files" in body.event)
  ) {
    return body;
  }

  return { ...body, event: { ...body.event, files: undefined } };
}

export class SlackAdmission {
  private tail = Promise.resolve();
  private readonly projectChat: ProjectChatAccess | undefined;
  private readonly projectChatScope: string;

  public constructor(
    private readonly intake: Intake,
    private readonly participants?: Intake,
  ) {
    const config = intake.bot();
    const settings = config?.projectChatAccess;
    this.projectChat = settings && new ProjectChatAccess(settings);
    this.projectChatScope = slackProjectChatScope(
      config?.slack.appId,
      intake.identity.team,
    );

    if (settings) {
      intake.store.projectChat.namespaceReserved(this.projectChatScope, true);
    }

    for (const route of settings?.routes ?? []) {
      intake.store.projectChat.conversation(
        this.projectChatScope,
        route.conversation,
        true,
      );
    }
  }

  public handler(open: () => boolean) {
    return async (body: unknown) => open() && this.receive(body, open);
  }

  private resumeBefore(input: NonNullable<ReturnType<Intake["route"]>>) {
    const before = input.eventId.slice(input.channel.length + 1);

    if (
      before !== input.thread &&
      !input.startsConversation &&
      !input.gate &&
      !this.intake.store.follows(input.conversation)
    ) {
      return before;
    }

    return;
  }

  public async receive(body: unknown, open: () => boolean = () => true) {
    const bot = this.intake.bot();

    if (!bot || !open()) {
      return false;
    }

    const projectChat = await this.receiveProjectChat(body, bot, open);

    if (projectChat !== undefined) {
      return projectChat;
    }

    const participants = this.participants;
    const text = participants && textOnly(body);
    const participant = participants?.route(text);

    if (participants && participant) {
      const thread = conversationKey(
        this.intake.key,
        participant.channel,
        participant.thread,
      );

      return participants.accept(
        text,
        undefined,
        this.intake.store.follows(thread),
      );
    }

    const current = () => open() && this.intake.bot() === bot;
    const reaction = routeReaction(body, bot, this.intake.identity);

    if (reaction) {
      if (
        this.intake.store.projectChat.conversation(
          this.projectChatScope,
          reaction.channel,
        )
      ) {
        return true;
      }

      return this.ordered(current, (admit) =>
        this.receiveReaction(reaction, bot, current, admit),
      );
    }

    const question = this.intake.question(body, current);

    if (question !== false && (await question)) {
      return false;
    }

    const meta = this.intake.meta(body, bot, current);

    if (meta !== false) {
      await meta;

      return false;
    }

    return bot.slack.inboundReactions
      ? this.ordered(current, (admit) =>
          this.receiveMessage(body, bot, current, admit),
        )
      : this.receiveMessage(body, bot, open);
  }

  private async receiveProjectChat(
    body: unknown,
    bot: BotConfig,
    open: () => boolean,
  ) {
    const { identity, slack, lifetime, store } = this.intake;
    const message = projectChatSlackMessage(body, bot, identity);

    if (!message) {
      return;
    }

    const scope = this.projectChatScope;

    if (!this.projectChat?.has(message.channel)) {
      const reserved =
        store.projectChat.conversation(scope, message.channel) ||
        store.projectChat.event(scope, message.eventId);

      return reserved ||
        (isExplicitProjectCommand(message.text) &&
          store.projectChat.namespaceReserved(scope))
        ? true
        : undefined;
    }

    store.projectChat.event(scope, message.eventId, true);

    if (
      !message.allowed ||
      !message.text ||
      store.projectChat.finished(scope, message.eventId)
    ) {
      return true;
    }

    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(2200)]);

    if (!slack.userInfo) {
      throw new Error("Project chat sender verification is unavailable");
    }

    if (
      !isSlackHuman(await slack.userInfo(message.actor, signal), message.actor)
    ) {
      return true;
    }

    const request = {
      appId: bot.slack.appId,
      tenantId: identity.team,
      conversationId: message.channel,
      conversationKind: "im" as const,
      actorId: message.actor,
      eventId: message.eventId,
      sourceAt: message.sourceAt,
      text: message.text,
      ...(message.replyTo && { replyTo: message.replyTo }),
    };

    if (!store.projectChat.remember(scope, request)) {
      return true;
    }

    const question = await this.projectChat.requestedQuestion(
      request,
      signal,
      async (text, sendSignal) => {
        sendSignal.throwIfAborted();

        if (
          !open() ||
          this.intake.bot() !== bot ||
          !slack.postProjectQuestion
        ) {
          throw projectQuestionNotSent;
        }

        try {
          return await slack.postProjectQuestion(
            message.channel,
            text,
            sendSignal,
          );
        } catch (error) {
          if (isDefiniteSlackSendRefusal(error)) {
            throw projectQuestionNotSent;
          }

          throw error;
        }
      },
      store.projectChat.questionRecovery(scope, message.channel),
    );

    if (question === true) {
      store.projectChat.finish(scope, message.eventId);

      return true;
    }

    const response =
      question ??
      (await this.projectChat.respond(
        request,
        signal,
        store.projectChat.recovery(scope, message.eventId),
      ));

    if (
      response === undefined ||
      !open() ||
      lifetime.aborted ||
      this.intake.bot() !== bot ||
      !store.projectChat.claimReply(scope, message.eventId)
    ) {
      throw new Error("Project chat reply delivery is pending");
    }

    try {
      await slack.post(message.channel, message.thread, response);
    } catch (error) {
      if (isDefiniteSlackSendRefusal(error)) {
        store.projectChat.releaseReply(scope, message.eventId);
      }

      throw new Error("Project chat reply delivery was not confirmed");
    }

    store.projectChat.finish(scope, message.eventId);

    return true;
  }

  /** Start lookups on arrival; only the durable writes wait their turn. */
  private async ordered(
    open: () => boolean,
    receive: (admit: Admission) => Promise<boolean>,
  ) {
    const before = this.tail;
    const slot = Promise.withResolvers<void>();
    this.tail = slot.promise;

    try {
      return await receive(async (write) => {
        await before;

        return open() && write();
      });
    } finally {
      // A rejected event must not let a later event pass an earlier lookup.
      await before;
      slot.resolve();
    }
  }

  private async receiveMessage(
    body: unknown,
    bot: BotConfig,
    open: () => boolean,
    admit: Admission = (write) => write(),
  ) {
    const { peers } = this.intake;
    const sender = botSender(body);

    if (sender && bot.access.peerCaptains && peers) {
      const verified = await peers
        .verify(sender, AbortSignal.timeout(peerLookupMs))
        .catch(() => false);

      if (!open()) {
        return false;
      }

      return admit(() =>
        this.intake.accept(body, verified ? sender : undefined),
      );
    }

    if (sender) {
      return admit(() => this.intake.accept(body));
    }

    return this.receiveHumanMessage(body, bot, open, admit);
  }

  private async receiveHumanMessage(
    body: unknown,
    bot: BotConfig,
    open: () => boolean,
    admit: Admission,
  ) {
    const { identity, slack } = this.intake;

    const denied = bot.access.replyToDeniedRequests
      ? deniedSlackRequest(body, bot, identity)
      : undefined;

    if (denied && !bot.participants?.users.includes(denied.user)) {
      return this.replyDenied(
        denied,
        () => open() && this.intake.bot() === bot,
      );
    }

    if (bot.resumeSlackThreads && slack.threadContext) {
      const input = this.intake.route(body);

      if (!input) {
        return false;
      }

      const before = this.resumeBefore(input);

      if (before !== undefined) {
        // No ACK on a transient lookup failure: Slack can redeliver.
        const history = await slack.threadContext({
          channel: input.channel,
          thread: input.thread,
          before,
          user: input.user,
          botUser: identity.user,
          appId: bot.slack.appId,
          team: identity.team,
          signal: AbortSignal.timeout(1800),
        });

        if (!open() || this.intake.bot() !== bot) {
          return false;
        }

        return admit(() =>
          this.intake.accept(
            body,
            undefined,
            history.messages.some((message) => message.author === "this_bot"),
          ),
        );
      }
    }

    return admit(() => this.intake.accept(body));
  }

  private async replyDenied(
    request: NonNullable<ReturnType<typeof deniedSlackRequest>>,
    open: () => boolean,
  ) {
    const { slack, lifetime, store, key } = this.intake;

    if (!slack.userInfo) {
      return false;
    }

    if (
      store.permissionDenials.has(key, request.eventId) ||
      store.permissionDenials.coolingDown(key, request.user)
    ) {
      return true;
    }

    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(1800)]);

    try {
      const info = await slack.userInfo(request.user, signal);

      if (!isSlackHuman(info, request.user) || signal.aborted || !open()) {
        return false;
      }

      if (store.permissionDenials.claim(key, request.eventId, request.user)) {
        void slack
          .post(request.channel, request.thread, chatPermissionDenied)
          .catch(() => {});
      }

      return true;
    } catch {
      return false;
    }
  }

  private async receiveReaction(
    input: Reaction,
    bot: BotConfig,
    open: () => boolean,
    admit: Admission,
  ) {
    const {
      channel,
      user,
      slackReaction: { ts },
    } = input;

    const { key, identity, lifetime, slack, store } = this.intake;
    let thread = store.slackReplyThread(key, channel, ts);

    if (!slack.userInfo || (!thread && !slack.reactionThread)) {
      return false;
    }

    // Both reads share the Socket Mode acknowledgement budget.
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(2200)]);

    try {
      if (!isSlackHuman(await slack.userInfo(user, signal), user)) {
        return false;
      }

      if (signal.aborted || !open()) {
        return false;
      }

      thread ??= await slack.reactionThread?.({
        channel,
        ts,
        appId: bot.slack.appId,
        identity,
        signal,
      });
    } catch {
      return false;
    }

    if (!thread || signal.aborted) {
      return false;
    }

    const root = thread;

    return admit(() => this.intake.reaction(input, root, bot));
  }
}
