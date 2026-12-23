import type { Database } from "bun:sqlite";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Result, Schema } from "effect";
import {
  type ProjectConversation,
  type ProjectConversationWrite,
  prepareProjectConversation,
  projectConversationWrite,
} from "./project-chat-conversation";
import type { BotConfig } from "../config";
import { ManagedIdentityTokenProvider } from "../lib/http-util";
import { chatPermissionDenied } from "../shared/registration";

export type { ProjectConversation } from "./project-chat-conversation";

type Settings = NonNullable<BotConfig["projectChatAccess"]>;

type Route = Settings["routes"][number];

export type ProjectChatMessage = {
  appId: string;
  tenantId: string;
  conversationId: string;
  conversationKind: "personal" | "im" | "groupChat";
  actorId: string;
  eventId: string;
  sourceAt: number;
  text: string;
  replyTo?: string;
};

export type ProjectQuestionTarget = Omit<
  ProjectChatMessage,
  "text" | "replyTo"
>;

export type VerifiedProjectQuestionMessage = {
  id: string;
  appId: string;
  conversationId: string;
  text: string;
};

type Command =
  | ProjectConversationWrite
  | { action: "conversation"; input: null }
  | { action: "check"; input: null }
  | { action: "status"; input: null }
  | {
      action: "issue-request";
      input: { title: string; summary: string; description: string };
    }
  | {
      action: "reply" | "advice";
      input: { questionId: string; messageId: string | null; text: string };
    }
  | { action: "pair"; input: { code: string } };

type QuestionInput = { questionId: string; messageId?: string };

type SignedRequest = {
  route: Route;
  message: ProjectQuestionTarget;
  key: ReturnType<typeof createPrivateKey>;
  headers: Headers;
  signal: AbortSignal;
};

type Permission = "enquiry" | "order" | "advice";

type QuestionAction =
  | "prepare-question"
  | "claim-question"
  | "question-delivery"
  | "record-question";

type Action = Command["action"] | QuestionAction;

type AccessQuery = { action: "access"; permission: Permission };

type Operation<A extends string = Action> = SignedRequest & {
  purpose: string;
  command: {
    action: A;
    input: Command["input"] | QuestionInput | { topic: string };
  };
  admissionId?: string;
};

const permissionFor: Record<Exclude<Action, "pair">, Permission> = {
  status: "enquiry",
  check: "enquiry",
  conversation: "enquiry",
  "prepare-question": "enquiry",
  "claim-question": "enquiry",
  "question-delivery": "enquiry",
  "record-question": "enquiry",
  advice: "advice",
  reply: "order",
  "draft-document": "order",
  "issue-request": "order",
};

type QuestionPost = { notSent: true } | { messageId: string };

type QuestionRecovery = {
  lookup: (id: string) => QuestionPost | undefined;
  save: (id: string, post: QuestionPost) => void;
  forget: (id: string) => void;
};

export const projectQuestionNotSent = new Error(
  "Project question was not sent",
);

type ApplyCheckpoint = {
  admissionId: string;
  state: "applying" | "applied" | "denied";
};

type ProjectChatRecovery = {
  checkpoint?: ApplyCheckpoint;
  plan?: ProjectConversationWrite;
  savePlan: (plan: ProjectConversationWrite) => boolean;
  begin: (id: string) => boolean;
  settle: (id: string, state: "applied" | "denied") => void;
};

const unavailable = "Project chat is unavailable right now. Please try again.";

const uncertainWrite =
  "I could not confirm whether your project request was recorded. Check the existing project record before sending a new request.";

const deniedDelivery = `${chatPermissionDenied} A previous request may already be recorded. Check the project record before sending it again.`;
const replyRetentionMs = 24 * 60 * 60_000;

const help =
  "You can ask for project status, submit an issue request, or reply to a project question here.";

export const isExplicitProjectCommand = (text: string) =>
  /^\s*\/project(?:\s|$)/i.test(text);

const operationResult = Schema.Struct({
  outcome: Schema.String,
  project: Schema.optional(Schema.String),
  canWrite: Schema.optional(Schema.NullOr(Schema.Boolean)),
  admissionId: Schema.optional(Schema.NullOr(Schema.String)),
  issuedId: Schema.optional(Schema.NullOr(Schema.String)),
  reference: Schema.optional(Schema.NullOr(Schema.String)),
  text: Schema.optional(Schema.NullOr(Schema.String)),
  answerAction: Schema.optional(
    Schema.NullOr(Schema.Literals(["reply", "advice"])),
  ),
  status: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        project: Schema.String,
        issues: Schema.Array(
          Schema.Struct({ state: Schema.String, count: Schema.Number }),
        ),
        update: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});

type OperationResult = typeof operationResult.Type;

class ProjectChatError extends Error {
  public constructor(public readonly accessDenied: boolean) {
    super(accessDenied ? chatPermissionDenied : unavailable);
  }
}

const accessFailure = (error: unknown) =>
  error instanceof ProjectChatError && error.accessDenied
    ? chatPermissionDenied
    : unavailable;

function parseCommand(message: ProjectChatMessage): Command | undefined {
  const text = message.text.trim().replace(/^\/project\s+/i, "");

  if (
    /^(?:(?:project )?status|what(?:'s| is) (?:the )?(?:project )?status)\??$/i.test(
      text,
    )
  ) {
    return { action: "status", input: null };
  }

  const [first, ...lines] = text.split(/\r?\n/);
  const pairing = /^pair ([0-9a-f]{48})$/i.exec(first ?? "");

  if (pairing?.[1] && lines.length === 0 && message.conversationKind === "im") {
    return { action: "pair", input: { code: pairing[1] } };
  }

  const [title, summary, ...description] = lines;

  if (
    first?.toLowerCase() === "issue request" &&
    title?.trim() &&
    summary?.trim()
  ) {
    return {
      action: "issue-request",
      input: {
        title: title.trim(),
        summary: summary.trim(),
        description: description.join("\n"),
      },
    };
  }

  const question =
    /^(reply|advice) ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(
      first ?? "",
    );

  const action = question?.[1]?.toLowerCase();
  const questionId = question?.[2];
  const answer = lines.join("\n").trim();

  const messageId =
    message.conversationKind === "groupChat" ? null : message.replyTo;

  if (
    (action === "reply" || action === "advice") &&
    questionId &&
    messageId !== undefined &&
    answer
  ) {
    return {
      action,
      input: { questionId, messageId, text: answer },
    };
  }

  return;
}

function projectCommand(
  message: ProjectChatMessage,
  recovery: ProjectChatRecovery | undefined,
  conversation: ProjectConversation | undefined,
  permissions: Route["permissions"],
): Command | AccessQuery | undefined {
  if (permissions) {
    const permission = /^\/project access (enquiry|order|advice)$/i
      .exec(message.text.trim())?.[1]
      ?.toLowerCase();

    if (
      permission === "enquiry" ||
      permission === "order" ||
      permission === "advice"
    ) {
      return { action: "access", permission };
    }
  }

  const known = parseCommand(message) ?? recovery?.plan;

  if (known) {
    return known;
  }

  if (conversation && !isExplicitProjectCommand(message.text)) {
    return { action: "conversation", input: null };
  }

  if (message.conversationKind === "groupChat") {
    return { action: "check", input: null };
  }

  return;
}

/** Chosen when a message has no typed command or saved plan; never admitted. */
function isFallback(command: Command) {
  return command.action === "check" || command.action === "conversation";
}

function isWrite(command: Command) {
  const { action } = command;

  return (
    action === "draft-document" ||
    action === "issue-request" ||
    action === "reply" ||
    action === "advice"
  );
}

function responseText(result: OperationResult) {
  if (result.outcome === "status" && result.status) {
    const { project, issues, update } = result.status;

    const counts = issues
      .map(({ state, count }) => `${state}: ${count}`)
      .join("\n");

    return [project, counts || "No issues yet.", update]
      .filter(Boolean)
      .join("\n\n");
  }

  if (
    result.outcome === "issue-created" ||
    result.outcome === "issue-recorded"
  ) {
    return result.reference
      ? `Created ${result.reference}.`
      : "Your issue request is recorded.";
  }

  if (result.reference && result.outcome === "draft-submitted") {
    return `Created draft ${result.reference} and requested approval from the configured approver.`;
  }

  if (result.reference && result.outcome === "draft-recorded") {
    return `Created draft ${result.reference}.`;
  }

  if (result.outcome === "answer-recorded") {
    return "Your response is recorded.";
  }

  throw new ProjectChatError(false);
}

export class ProjectChatAccess {
  private readonly routes: ReadonlyMap<string, Route>;
  private readonly active = new Set<string>();
  private readonly base: string;
  private readonly managedIdentity: ManagedIdentityTokenProvider | undefined;

  public constructor(
    private readonly settings: Settings,
    private readonly fetcher: (
      url: string,
      init: RequestInit,
    ) => Promise<Response> = fetch,
  ) {
    this.routes = new Map(
      settings.routes.map((route) => [route.conversation, route]),
    );
    this.base = settings.baseUrl.replace(/\/+$/, "");
    this.managedIdentity =
      settings.managedIdentity &&
      new ManagedIdentityTokenProvider(settings.managedIdentity);
  }

  public has(conversation: string) {
    return this.routes.has(conversation);
  }

  public isSharedTeams(conversation: string) {
    return this.routes.get(conversation)?.conversationKind === "groupChat";
  }

  public async agentAdmission(
    message: ProjectQuestionTarget,
    signal: AbortSignal,
  ) {
    const route = this.routes.get(message.conversationId);

    if (
      route?.handler !== "agent" ||
      route.permissions ||
      message.conversationKind !== "groupChat"
    ) {
      return chatPermissionDenied;
    }

    try {
      const { key, headers } = await this.credentials(signal);

      const { outcome, status, canWrite } = await this.call({
        route,
        purpose: "conversation",
        message,
        command: { action: "conversation", input: null },
        key,
        headers,
        signal,
      });

      if (
        outcome === "conversation" &&
        status?.project &&
        typeof canWrite === "boolean"
      ) {
        return {
          routeId: route.id,
          generation: route.generation,
          project: status.project,
          role: canWrite ? ("Contributor" as const) : ("Viewer" as const),
        };
      }

      return unavailable;
    } catch (error) {
      return accessFailure(error);
    }
  }

  private async accessQuery(
    route: Route,
    message: ProjectChatMessage,
    signal: AbortSignal,
    query: Permission,
  ) {
    try {
      const { project } = await this.authorise(
        { route, message, ...(await this.credentials(signal)), signal },
        query,
      );

      return `${project} permits this ${query}. Each action still needs its own checks.`;
    } catch (error) {
      return accessFailure(error);
    }
  }

  public async respond(
    message: ProjectChatMessage,
    signal: AbortSignal,
    recovery?: ProjectChatRecovery,
    conversation?: ProjectConversation,
  ): Promise<string | undefined> {
    const route = this.routes.get(message.conversationId);

    if (!route) {
      return chatPermissionDenied;
    }

    const command = projectCommand(
      message,
      recovery,
      conversation,
      route.permissions,
    );

    if (!command) {
      return help;
    }

    return this.applyCommand(
      route,
      message,
      signal,
      command,
      recovery,
      conversation,
    );
  }

  private async applyCommand(
    route: Route,
    message: ProjectChatMessage,
    signal: AbortSignal,
    initial: Command | AccessQuery,
    recovery?: ProjectChatRecovery,
    conversation?: ProjectConversation,
  ) {
    if (initial.action === "access") {
      return this.accessQuery(route, message, signal, initial.permission);
    }

    let command = initial;
    let mutates = isWrite(command);

    const checkpoint = recovery?.checkpoint;
    let writeNeedsConfirmation = mutates && checkpoint !== undefined;
    let applied = checkpoint?.state === "applied";

    // An admitted command is recovered. A fallback means its plan was lost.
    if (checkpoint && (checkpoint.state === "denied" || isFallback(command))) {
      return checkpoint.state === "denied"
        ? chatPermissionDenied
        : uncertainWrite;
    }

    const activeKey = JSON.stringify([message.conversationId, message.eventId]);

    if (this.active.has(activeKey)) {
      return;
    }

    this.active.add(activeKey);

    try {
      const { key, headers } = await this.credentials(signal);

      const perform = (
        purpose: string,
        action: Command,
        admissionId?: string,
      ) =>
        this.call({
          route,
          purpose,
          message,
          command: action,
          ...(admissionId && { admissionId }),
          key,
          headers,
          signal,
        });

      if (command.action === "conversation" && conversation) {
        const plan = await prepareProjectConversation({
          conversation,
          message: message.text,
          signal,
          read: () =>
            perform("conversation", { action: "conversation", input: null }),
          savePlan: recovery?.savePlan,
        });

        if (plan === undefined || typeof plan === "string") {
          return plan;
        }

        command = plan;
        mutates = true;
      }

      if (command.action === "check") {
        return (await perform("check", command)).outcome === "available"
          ? help
          : unavailable;
      }

      if (command.action === "pair") {
        const paired = await perform("pair", command);

        return paired.outcome === "linked"
          ? "Your Slack and project accounts are linked."
          : unavailable;
      }

      let admissionId = checkpoint?.admissionId;

      if (!admissionId) {
        const admitted = await perform("admit", command);

        if (admitted.outcome !== "admitted" || !admitted.admissionId) {
          throw new ProjectChatError(false);
        }

        admissionId = admitted.admissionId;

        if (recovery && !recovery.begin(admissionId)) {
          return;
        }

        writeNeedsConfirmation = mutates;

        try {
          await perform("apply", command, admissionId);
        } catch (error) {
          if (error instanceof ProjectChatError && error.accessDenied) {
            recovery?.settle(admissionId, "denied");

            return chatPermissionDenied;
          }

          if (!mutates || signal.aborted) {
            throw error;
          }

          // A lost response can conceal a committed write. Only read its receipt.
          const restored = responseText(
            await perform("deliver", command, admissionId),
          );

          recovery?.settle(admissionId, "applied");

          return restored;
        }

        applied = true;
        recovery?.settle(admissionId, "applied");
      }

      const permitted = await perform("deliver", command, admissionId);

      return responseText(permitted);
    } catch (error) {
      const definitiveRefusal =
        error instanceof ProjectChatError && error.accessDenied;

      if (writeNeedsConfirmation) {
        return definitiveRefusal && applied ? deniedDelivery : uncertainWrite;
      }

      return definitiveRefusal ? chatPermissionDenied : unavailable;
    } finally {
      this.active.delete(activeKey);
    }
  }

  public async requestedQuestion(
    message: ProjectChatMessage,
    signal: AbortSignal,
    send: (text: string, signal: AbortSignal) => Promise<string>,
    recovery?: QuestionRecovery,
  ): Promise<true | string | undefined> {
    const requested =
      /^\s*(?:\/project\s+)?question\s+([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\s*$/i.exec(
        message.text,
      );

    const questionId = requested?.[1]?.toLowerCase();

    if (!questionId) {
      return;
    }

    try {
      const result = await this.publishQuestion({
        target: message,
        questionId,
        signal,
        send: (_target, text, sendSignal) => send(text, sendSignal),
        ...(recovery && { recovery }),
      });

      if (result.notSent) {
        return "This project question was not sent. Ask the operator to authorise a replacement question.";
      }

      return (
        result.delivered ||
        "I could not confirm delivery of this project question. Check for the original question message."
      );
    } catch (error) {
      return accessFailure(error);
    }
  }

  /** Called by a trusted operator integration with a verified direct destination. */
  public async publishQuestion(input: {
    target: ProjectQuestionTarget;
    questionId: string;
    send: (
      destination: ProjectQuestionTarget,
      text: string,
      signal: AbortSignal,
    ) => Promise<string>;
    signal: AbortSignal;
    recovery?: QuestionRecovery;
  }) {
    const { target, questionId, send, signal, recovery } = input;
    const perform = await this.questionOperations(target, signal);
    const prepared = await perform("prepare-question", { questionId });
    const id = prepared.issuedId;

    if (id !== questionId) {
      throw new ProjectChatError(false);
    }

    if (prepared.outcome === "question-delivered") {
      recovery?.forget(id);

      return { id, delivered: true };
    }

    const previous = recovery?.lookup(id);

    if (previous && "notSent" in previous) {
      return { id, delivered: false, notSent: true };
    }

    if (previous) {
      const recorded = await perform("record-question", {
        questionId: id,
        messageId: previous.messageId,
      });

      const delivered = recorded.outcome === "question-delivered";

      if (delivered) {
        recovery?.forget(id);
      }

      return { id, delivered };
    }

    const claimed = await perform("claim-question", { questionId: id });

    if (claimed.outcome === "question-delivered") {
      return { id, delivered: true };
    }

    if (
      claimed.outcome !== "question-claimed" ||
      !claimed.text ||
      !claimed.answerAction
    ) {
      return { id, delivered: false };
    }

    let sendStarted = false;

    try {
      const delivery = await perform("question-delivery", { questionId: id });

      if (delivery.outcome !== "question-deliverable") {
        throw projectQuestionNotSent;
      }

      signal.throwIfAborted();
      sendStarted = true;

      const instruction =
        target.conversationKind === "groupChat"
          ? "Mention me in this chat with"
          : "Reply to this message with";

      const messageId = await send(
        target,
        `${claimed.text}\n\n${instruction} ${claimed.answerAction} ${id} on the first line and your answer below.`,
        signal,
      );

      recovery?.save(id, { messageId });

      const recorded = await perform("record-question", {
        questionId: id,
        messageId,
      });

      const delivered = recorded.outcome === "question-delivered";

      if (delivered) {
        recovery?.forget(id);
      }

      return { id, delivered };
    } catch (error) {
      if (!sendStarted || error === projectQuestionNotSent) {
        recovery?.save(id, { notSent: true });

        return { id, delivered: false, notSent: true };
      }

      // The gateway may have sent the question before losing its receipt. A
      // Later attempt must reconcile the original message, not send it again.
      return { id, delivered: false };
    }
  }

  /** Reconcile a verified original delivery after an ambiguous send. */
  public async recordQuestionDelivery(
    target: ProjectQuestionTarget,
    questionId: string,
    message: VerifiedProjectQuestionMessage,
    signal: AbortSignal,
  ) {
    if (
      message.appId.toLowerCase() !== target.appId.toLowerCase() ||
      message.conversationId !== target.conversationId ||
      !message.text.includes(questionId)
    ) {
      return false;
    }

    const perform = await this.questionOperations(target, signal);

    const recorded = await perform("record-question", {
      questionId,
      messageId: message.id,
    });

    return recorded.outcome === "question-delivered";
  }

  private async questionOperations(
    target: ProjectQuestionTarget,
    signal: AbortSignal,
  ) {
    const route = this.routes.get(target.conversationId);

    if (!route || route.handler === "agent") {
      throw new ProjectChatError(true);
    }

    const { key, headers } = await this.credentials(signal);

    return (purpose: QuestionAction, input: QuestionInput) =>
      this.call({
        route,
        purpose,
        message: target,
        command: { action: purpose, input },
        key,
        headers,
        signal,
      });
  }

  private async credentials(signal: AbortSignal) {
    const key = createPrivateKey(
      await readFile(this.settings.signingKeyPath, { signal }),
    );

    return { key, headers: await this.headers(signal) };
  }

  private async headers(signal: AbortSignal) {
    const token = this.settings.tokenEnv
      ? process.env[this.settings.tokenEnv]?.trim()
      : await waitWithSignal(this.managedIdentity?.getToken(), signal);

    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json",
    });

    if (!token) {
      throw new ProjectChatError(false);
    }

    headers.set("authorization", `Bearer ${token}`);

    for (const [name, variable] of Object.entries(this.settings.headersEnv)) {
      const value = process.env[variable]?.trim();

      if (!value) {
        throw new ProjectChatError(false);
      }

      headers.set(name, value);
    }

    return headers;
  }

  private async authorise(request: SignedRequest, action: Permission) {
    const topic = request.route.permissions?.adviceTopic;

    if (action === "advice" && !topic) {
      throw new ProjectChatError(true);
    }

    const result = await this.send({
      ...request,
      purpose: "authorise",
      command: {
        action,
        input: action === "advice" && topic ? { topic } : null,
      },
    });

    if (
      result.outcome !== "allowed" ||
      !result.project ||
      typeof result.canWrite !== "boolean" ||
      (action === "order" && !result.canWrite)
    ) {
      throw new ProjectChatError(true);
    }

    return result;
  }

  private async call(input: Operation) {
    const { route, message, key, headers, signal, command } = input;

    if (route.permissions && command.action !== "pair") {
      const action = permissionFor[command.action];
      await this.authorise({ route, message, key, headers, signal }, action);
    }

    return this.send(input);
  }

  private async send(input: Operation<Action | Permission>) {
    const {
      route,
      purpose,
      message,
      command,
      admissionId,
      key,
      headers,
      signal,
    } = input;

    const bytes = Buffer.from(
      JSON.stringify({
        audience: "subspace:project-chat:v1",
        purpose,
        routeId: route.id,
        generation: route.generation,
        appId: message.appId,
        tenantId: message.tenantId,
        conversationId: message.conversationId,
        conversationKind: message.conversationKind,
        actorId: message.actorId,
        requestId: message.eventId,
        observedAt: Math.floor(Date.now() / 1000),
        sourceAt: message.sourceAt,
        action: command.action,
        admissionId,
        input: command.input,
      }),
    );

    const signature = sign("sha256", bytes, { key, dsaEncoding: "ieee-p1363" });

    const response = await this.fetcher(
      `${this.base}/routes/${route.id}/operations/${purpose}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          payload: bytes.toString("base64"),
          signature: signature.toString("base64"),
        }),
        redirect: "error",
        signal,
      },
    );

    if (!response.ok) {
      await response.body?.cancel();
      throw new ProjectChatError(
        [401, 403, 404, 409].includes(response.status),
      );
    }

    const decoded = Schema.decodeUnknownResult(operationResult)(
      await response.json(),
    );

    if (Result.isFailure(decoded)) {
      throw new ProjectChatError(false);
    }

    return decoded.success;
  }
}

async function waitWithSignal(
  promise: Promise<string> | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted();

  if (!promise) {
    return;
  }

  const aborted = Promise.withResolvers<never>();

  const cancel = () => {
    aborted.reject(signal.reason);
  };

  signal.addEventListener("abort", cancel, { once: true });

  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export class ProjectChatReceipts {
  public constructor(private readonly db: Database) {
    this.db.run(`CREATE TABLE IF NOT EXISTS project_chat_pending (
      scope TEXT NOT NULL, eventId TEXT NOT NULL, bodyDigest TEXT NOT NULL, received INTEGER NOT NULL,
      admissionId TEXT, applyState TEXT,
      PRIMARY KEY (scope, eventId));
      CREATE INDEX IF NOT EXISTS project_chat_pending_age ON project_chat_pending(received);
      CREATE TABLE IF NOT EXISTS project_chat_replies (
        scope TEXT NOT NULL, eventId TEXT NOT NULL, received INTEGER NOT NULL, finished INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, eventId));
      CREATE INDEX IF NOT EXISTS project_chat_replies_age ON project_chat_replies(received);
      CREATE TABLE IF NOT EXISTS project_chat_plans (
        scope TEXT NOT NULL, eventId TEXT NOT NULL, plan TEXT NOT NULL, received INTEGER NOT NULL,
        PRIMARY KEY (scope, eventId));
      CREATE TABLE IF NOT EXISTS project_chat_question_posts (
        scope TEXT NOT NULL, questionId TEXT NOT NULL, messageId TEXT, PRIMARY KEY (scope, questionId));`);
  }

  public remember(scope: string, message: ProjectChatMessage) {
    const bodyDigest = createHash("sha256")
      .update(JSON.stringify(message))
      .digest("hex");

    return this.db.transaction(() => {
      const now = Date.now();
      // A plan outlives the reply window while its write is admitted.
      this.db
        .query(
          `DELETE FROM project_chat_plans WHERE received < ? AND NOT EXISTS (
            SELECT 1 FROM project_chat_pending AS pending
            WHERE pending.scope=project_chat_plans.scope
              AND pending.eventId=project_chat_plans.eventId
              AND pending.admissionId IS NOT NULL)`,
        )
        .run(now - replyRetentionMs);
      this.db
        .query(
          "DELETE FROM project_chat_pending WHERE admissionId IS NULL AND received < ?",
        )
        .run(now - 40 * 60_000);
      this.db
        .query(
          "INSERT OR IGNORE INTO project_chat_pending (scope,eventId,bodyDigest,received) VALUES (?, ?, ?, ?)",
        )
        .run(scope, message.eventId, bodyDigest, now);

      const stored = this.db
        .query<{ bodyDigest: string }, [string, string]>(
          "SELECT bodyDigest FROM project_chat_pending WHERE scope=? AND eventId=?",
        )
        .get(scope, message.eventId);

      return stored?.bodyDigest === bodyDigest;
    })();
  }

  public finished(scope: string, eventId: string) {
    return (
      this.db
        .query(
          "SELECT 1 FROM project_chat_replies WHERE scope=? AND eventId=? AND finished=1 AND received>=?",
        )
        .get(scope, eventId, Date.now() - replyRetentionMs) !== null
    );
  }

  public replyClaimed(scope: string, eventId: string) {
    return (
      this.db
        .query(
          "SELECT 1 FROM project_chat_replies WHERE scope=? AND eventId=? AND received>=?",
        )
        .get(scope, eventId, Date.now() - replyRetentionMs) !== null
    );
  }

  public recovery(scope: string, eventId: string): ProjectChatRecovery {
    const row = this.db
      .query<ApplyCheckpoint, [string, string]>(
        "SELECT admissionId, applyState AS state FROM project_chat_pending WHERE scope=? AND eventId=? AND admissionId IS NOT NULL",
      )
      .get(scope, eventId);

    const stored = this.db
      .query<{ plan: string }, [string, string]>(
        "SELECT plan FROM project_chat_plans WHERE scope=? AND eventId=?",
      )
      .get(scope, eventId);

    const decoded =
      stored &&
      Schema.decodeUnknownResult(projectConversationWrite)(
        JSON.parse(stored.plan),
      );

    return {
      ...(row && { checkpoint: row }),
      ...(decoded && Result.isSuccess(decoded) && { plan: decoded.success }),
      savePlan: (plan) =>
        this.db
          .query(
            "INSERT OR IGNORE INTO project_chat_plans (scope,eventId,plan,received) VALUES (?,?,?,?)",
          )
          .run(scope, eventId, JSON.stringify(plan), Date.now()).changes === 1,
      begin: (id) =>
        this.db
          .query(
            "UPDATE project_chat_pending SET admissionId=?, applyState='applying' WHERE scope=? AND eventId=? AND admissionId IS NULL",
          )
          .run(id, scope, eventId).changes === 1,
      settle: (id, state) => {
        this.db
          .query(
            "UPDATE project_chat_pending SET applyState=? WHERE scope=? AND eventId=? AND admissionId=?",
          )
          .run(state, scope, eventId, id);
      },
    };
  }

  public finish(scope: string, eventId: string) {
    this.db.transaction(() => {
      this.db
        .query(
          "INSERT INTO project_chat_replies (scope,eventId,received,finished) VALUES (?,?,?,1) ON CONFLICT(scope,eventId) DO UPDATE SET finished=1",
        )
        .run(scope, eventId, Date.now());
      this.db
        .query("DELETE FROM project_chat_pending WHERE scope=? AND eventId=?")
        .run(scope, eventId);
      this.db
        .query("DELETE FROM project_chat_plans WHERE scope=? AND eventId=?")
        .run(scope, eventId);
    })();
  }

  private reserve(botKey: string, eventId: string, protect = false) {
    if (protect) {
      this.db
        .query(
          "INSERT OR IGNORE INTO ignored_events (botKey,eventId) VALUES (?,?)",
        )
        .run(botKey, eventId);

      return true;
    }

    return (
      this.db
        .query("SELECT 1 FROM ignored_events WHERE botKey=? AND eventId=?")
        .get(botKey, eventId) !== null
    );
  }

  public conversation(scope: string, conversation: string, reserve = false) {
    return this.reserve(
      `project-chat-conversation:${scope}`,
      conversation,
      reserve,
    );
  }

  public namespaceReserved(scope: string, reserve = false) {
    return this.reserve("project-chat-namespace", scope, reserve);
  }

  public questionRecovery(
    scope: string,
    conversation: string,
  ): QuestionRecovery {
    const key = JSON.stringify([scope, conversation]);

    return {
      lookup: (id) => {
        const row = this.db
          .query<{ messageId: string | null }, [string, string]>(
            "SELECT messageId FROM project_chat_question_posts WHERE scope=? AND questionId=?",
          )
          .get(key, id);

        return row?.messageId
          ? { messageId: row.messageId }
          : row
            ? { notSent: true }
            : undefined;
      },
      save: (id, post) => {
        this.db
          .query(
            "INSERT OR IGNORE INTO project_chat_question_posts (scope,questionId,messageId) VALUES (?,?,?)",
          )
          .run(key, id, "messageId" in post ? post.messageId : null);
      },
      forget: (id) => {
        this.db
          .query(
            "DELETE FROM project_chat_question_posts WHERE scope=? AND questionId=?",
          )
          .run(key, id);
      },
    };
  }

  public claimReply(scope: string, eventId: string) {
    return this.db.transaction(() => {
      const now = Date.now();
      this.db
        .query("DELETE FROM project_chat_replies WHERE received < ?")
        .run(now - replyRetentionMs);

      return (
        this.db
          .query(
            "INSERT OR IGNORE INTO project_chat_replies (scope,eventId,received) VALUES (?,?,?)",
          )
          .run(scope, eventId, now).changes === 1
      );
    })();
  }

  public releaseReply(scope: string, eventId: string) {
    this.db
      .query(
        "DELETE FROM project_chat_replies WHERE scope=? AND eventId=? AND finished=0",
      )
      .run(scope, eventId);
  }
}
