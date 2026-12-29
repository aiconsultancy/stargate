import { setTimeout as delay } from "node:timers/promises";
import { Effect, Fiber, FiberMap, Schedule } from "effect";
import type { Logger } from "pino";
import {
  ActivityDelivery,
  type ActivityHandle,
} from "../chat/activity/activity-delivery";
import {
  agentFilesLocal,
  deliverAttachments,
} from "../chat/attachments/attachment-delivery";
import {
  type Attachment,
  type PublishedFile,
  checkAttachments,
  parseAttachments,
} from "../chat/attachments/attachments";
import { prepareOfficeAttachments } from "../chat/attachments/office-text";
import {
  type AgentBackend,
  type PromptSourceContext,
  type SteerInput,
  type SteerResult,
  type Transcript,
  type TranscriptEntry,
  TranscriptUnavailable,
  latestInput,
  sourceLine,
} from "../backends/backend";
import { cancellationTarget } from "./cancellation";
import { projectChatAttachments } from "./project-chat-input";
import type { BotConfig } from "../config";
import { abortable, runAbortable } from "../lib/effect";
import {
  fleetResultSource,
  initialBriefingPlacement,
} from "../coordination/fleet/fleet-source";
import type {
  AttachmentInput,
  GatewayAccessContext,
  GatewayTransport,
  RequestOutcome,
  TransportDelivery,
} from "./ports";
import {
  TurnBudget,
  maintenanceText,
} from "../automation/maintenance/maintenance";
import { startMaintenanceDelivery } from "../automation/maintenance/maintenance-delivery";
import {
  type DrainControl,
  type MaintenanceDrain,
  drainNoticeID,
  drainNoticePhase,
  drainNoticeText,
} from "../automation/maintenance/maintenance-drain";
import { textMentionNote } from "../shared/mentions";
import {
  MetaCommands,
  type MetaOptions,
  metaCandidate,
} from "../chat/meta-commands/meta-commands";
import {
  type NotificationReader,
  notificationNote,
} from "../notifications/preferences/notifications";
import {
  type PeerDirectory,
  type PeerSender,
  peerPrefix,
  peerTurnsPerHour,
  peerWindowMs,
} from "./peers";
import { resolveQuestionSettings } from "../chat/questions/question-settings";
import { type QuestionPort, Questions } from "../chat/questions/questions";
import type { QuestionControl } from "../chat/questions/text-controls";
import { parseReactionReply } from "../shared/reactions";
import {
  type AttachmentInputFailure,
  AttachmentInputUnavailable,
  BackendFailure,
  CompactionOutputLimit,
  PendingBackendQuestion,
  PromptNotSubmitted,
  type RequestFailure,
  failureText,
  providerFailure,
} from "../shared/request-failure";
import {
  type Identity,
  botKey,
  chunks,
  conversationKey,
  isAllowedChannel,
  isAllowedUser,
  routeEvent,
  type routeReaction,
  transcriptChunks,
} from "./routing";
import { type ReplyChunk, replyText } from "../shared/slack-format";
import { SlackDecisionQuestions } from "../chat/questions/slack-decision-questions";
import { SlackQuestionControls } from "../chat/questions/slack-questions";
import {
  type CaptainCursor,
  type CaptainTranscript,
  type Incoming,
  type Job,
  type JobStatus,
  type Store,
  TranscriptConflict,
} from "./store";
import { LiveReply } from "./streaming";
import { startTurnFeedback } from "./quota-notice";
import {
  type ThreadContext,
  ThreadContextUnavailable,
  withThreadContext,
} from "./thread-context";
import {
  type Transcriber,
  TranscriptionUnavailable,
  isMedia,
  spokenMention,
  spokenMentionNote,
  transcribeMedia,
} from "../chat/transcription/transcription";
import { turnProgressText } from "../shared/turn-progress";
import type { UpdateReceipt } from "../automation/maintenance/update-notice";
import { resolveWaiting } from "../config/waiting-overrides";
import { botDisplayName, waitingPhrase } from "../shared/waiting";

const retryAt = (job: Job) =>
  Date.now() + Math.min(60_000, 1000 * 2 ** job.attempts);

class InitialBriefingUnneeded extends Error {}

class InitialBriefingDeferred extends PromptNotSubmitted {}

type Recheck = (
  job: Job,
  signal: AbortSignal,
  phase: "intake" | "prompt" | "delivery",
) => Promise<boolean>;

// Catch-up retries read history only; they never prompt the agent.
const retryCeilingMs = 5 * 60 * 1000;

// Greybeard: one catch-up may read every page after its cursor within this
// Limit. A longer read fails, keeps the cursor and retries; a server-side
// "messages after ID" query is the upgrade path for very long sessions.
const catchUpReadMs = 5 * 60 * 1000;

// Short retries let a just-settled turn receive its final completion mark.
const finalReadDelaysMs = [100, 200, 400];

// A bad history projection must not strand later requests on a shared pin.
const replyWaitMs = 30_000;

const gapNote =
  "_Stargate could not find its last delivered message in session history; earlier replies may be missing. This reply starts at your request._";

type FinalTranscript = Transcript & { gap?: true; anchored?: true };

type ExpectedReply = { job: number; captain: CaptainCursor | undefined };

/** True when a settled message of this turn asked for no Slack post. */
function transcriptSilent(entries: readonly TranscriptEntry[]) {
  return entries.some((entry) => parseReactionReply(entry.text).silent);
}

/** Settled public text without reply controls; never applies a reaction. */
export function transcriptReply(entries: readonly TranscriptEntry[]) {
  return entries
    .values()
    .map((entry) =>
      parseAttachments(parseReactionReply(entry.text).text).text.replace(
        /^(?:\r?\n)+|(?:\r?\n)+$/g,
        "",
      ),
    )
    .filter((text) => text.trim())
    .toArray()
    .join("\n\n");
}

/** A message that starts with the silent directive publishes no files. */
export function transcriptAttachments(entries: readonly TranscriptEntry[]) {
  return [
    ...new Map(
      entries
        .flatMap(
          (entry) =>
            parseAttachments(parseReactionReply(entry.text).text).files,
        )
        .map((file) => [file.path, file]),
    ).values(),
  ];
}

type TurnInput = {
  job: Job;
  config: GatewayConfig;
  text: string;
  ids: readonly string[];
  briefingLifetime: AbortSignal;
  heard: Awaited<ReturnType<typeof transcribeMedia>> | undefined;
  transcriber: Transcriber | undefined;
  signal: AbortSignal;
};

/**
 * Registration settings the transport-neutral worker reads. A Slack
 * `BotConfig` carries `slack` and enables Slack-only intake and controls.
 */
export type GatewayConfig =
  | BotConfig
  | (Pick<
      BotConfig,
      | "id"
      | "displayName"
      | "backend"
      | "concurrency"
      | "turnTimeoutMs"
      | "waiting"
      | "crewActivity"
      | "transcription"
    > & { steerThreadFollowUps?: boolean });

function statusText(
  job: Job,
  cause: RequestFailure,
  transport: GatewayTransport,
) {
  return job.deferDelivery && cause === "history"
    ? "The agent finished, but its public reply is not yet readable in session history. Stargate will retain it locally when it becomes readable. The request was not repeated."
    : (transport.failureText?.(cause) ?? failureText(cause));
}

/** The failure a thrown error names when no signal ended the turn. */
function errorFailure(
  error: unknown,
  attachmentFailure?: AttachmentInputFailure,
): RequestFailure {
  if (error instanceof BackendFailure) {
    return error.failure;
  }

  if (error instanceof PendingBackendQuestion) {
    return "pending-question";
  }

  if (error instanceof CompactionOutputLimit) {
    return "compaction-output-limit";
  }

  if (error instanceof ThreadContextUnavailable) {
    return "context";
  }

  if (error instanceof AttachmentInputUnavailable) {
    return attachmentFailure ?? "attachments";
  }

  if (error instanceof TranscriptionUnavailable) {
    return "transcription";
  }

  return "backend";
}

/** Unknown native outcomes stay open in the wire view. */
function knownRequestFailure(cause: RequestFailure) {
  const provider = providerFailure(cause);

  return (
    cause !== "interrupted" &&
    cause !== "history" &&
    cause !== "backend" &&
    !(provider?.kind === "network" && provider.ran)
  );
}

/** Only chat requests have wire provenance, and only an observer reads it. */
function activityRequestsFor(transport: GatewayTransport, job: Job) {
  return !job.deferDelivery && transport.activityRequests
    ? () => transport.activityRequests?.(job) ?? []
    : undefined;
}

/** Slack rules: bot/app/workspace namespace and Slack message timestamps. */
export function slackTransport(
  config: BotConfig,
  identity: Identity,
): GatewayTransport {
  return {
    name: "slack",
    key: botKey(config, identity),
    allowed: (user, channel) =>
      isAllowedUser(config, user) && isAllowedChannel(config, channel),
    source(job) {
      if (job.slackReaction) {
        return {
          channel: job.channel,
          thread: job.thread,
          message: job.slackReaction.ts,
          user: job.user,
          reaction: job.slackReaction,
        };
      }

      const message = job.eventId.slice(job.channel.length + 1);

      if (
        !job.eventId.startsWith(`${job.channel}:`) ||
        !/^\d{1,16}\.\d{1,6}$/.test(message)
      ) {
        return;
      }

      return {
        channel: job.channel,
        thread: job.thread,
        message,
        user: job.user,
        ...(job.sender === "captain" && { sender: "captain" as const }),
      };
    },
    note: (job) =>
      job.sender === "captain" ? peerPrefix(job.user) : undefined,
  };
}

export class Gateway {
  private followUpTask: Promise<void> | undefined;
  private readonly meta: MetaCommands;
  private readonly activity: ActivityDelivery;
  private readonly cancellations = new Map<number, AbortController>();
  /** Conversations needing catch-up, with read-retry backoff state. */
  private readonly settled = new Map<
    string,
    { attempts: number; at: number }
  >();
  /** Deleted sessions or lost cursors: no background probes until a request. */
  private readonly unavailable = new Set<string>();
  /** Slack intake, controls and thread context; absent for other transports. */
  private bot: BotConfig | undefined;
  private transport: GatewayTransport;
  private paused = false;
  private active = 0;
  private notificationFault = false;
  private mutedAdmissions = 0;
  /** Every job a worker holds, with the transport rules of its start. */
  private readonly turnPolicies = new Map<number, GatewayTransport>();
  public readonly key: string;
  private questions: Questions | undefined;
  private readonly supportsQuestions: boolean;
  private readonly slackQuestions: SlackQuestionControls | undefined;
  private readonly slackDecisions: SlackDecisionQuestions | undefined;
  private readonly questionLifetime = new AbortController();
  public constructor(
    private config: GatewayConfig,
    private readonly identity: Identity,
    private readonly store: Store,
    private readonly backend: AgentBackend,
    private readonly slack: TransportDelivery,
    private readonly log: Logger,
    /** Present only when the bot configures transcription. */
    private transcriber?: Transcriber,
    /** Slack user directory for peer captain checks. */
    private readonly peers?: PeerDirectory,
    /** Defaults to Slack rules for a Slack `BotConfig`. */
    transport?: GatewayTransport,
    /** Separate Slack preferences, never a reply-delivery access rule. */
    private readonly notifications?: NotificationReader,
    metaOptions?: MetaOptions,
    private readonly updateNotice?: (
      sessionID: string,
      signal: AbortSignal,
    ) => Promise<void>,
    /** Host-wide maintenance drain: holds new turns, never running work. */
    private readonly drain?: DrainControl,
  ) {
    this.meta = new MetaCommands(store.meta, slack, metaOptions);
    drain?.attach?.({
      broadcast: (record, signal) => this.broadcastDrain(record, signal),
      ...(backend.resumeMaintenance && {
        resume: (signal) =>
          backend.resumeMaintenance?.(signal) ??
          Promise.resolve({ remaining: 0 }),
      }),
    });
    this.bot = "slack" in config ? config : undefined;

    const selected =
      transport ?? (this.bot ? slackTransport(this.bot, identity) : undefined);

    if (!selected) {
      throw new Error("Gateway transport is required");
    }

    this.transport = selected;
    this.key = selected.key;
    this.slackDecisions =
      this.bot && slack.update
        ? SlackDecisionQuestions.create(
            store.slackDecisions,
            async (channel, message, content) =>
              slack.update?.(
                channel,
                message,
                content.text,
                undefined,
                content,
              ),
            this.key,
            identity,
            {
              allowed: (job) => this.allowed(job),
              auditDecision: metaOptions?.auditDecision,
              participant: metaOptions?.decisionParticipant,
            },
          )
        : undefined;

    if (this.bot && config.backend.type === "opencode") {
      this.slackQuestions = new SlackQuestionControls(
        store,
        slack,
        () => this.bot,
        identity,
        async (user) => (await metaOptions?.isHuman?.(user)) === true,
        async () =>
          this.bot
            ? resolveQuestionSettings(this.bot)
            : {
                enabled: false,
                timeoutMs: 900_000,
                answer: "requester" as const,
              },
        async (job, token, answer, user) => {
          await this.answerQuestion(
            { ...job, user },
            { target: identity.user, token, answer },
          );
        },
      );
    }

    this.supportsQuestions = !!(
      backend.pendingQuestions &&
      backend.questionState &&
      backend.questionBelongsToInput &&
      backend.replyQuestion &&
      backend.questionInputSettled
    );
    this.enableQuestions();
    this.activity = new ActivityDelivery(
      backend,
      slack,
      () => this.config.crewActivity,
      (job) =>
        !job.deferDelivery &&
        (this.turnPolicies.get(job.id) ?? this.transport).allowed(
          job.user,
          job.channel,
          job,
        ) &&
        this.allowed(job),
      log,
      { store: this.store.activityRecords },
    );
  }

  private enableQuestions() {
    if (
      !this.questions &&
      this.supportsQuestions &&
      (this.transport.questions || this.slackQuestions)
    ) {
      this.questions = new Questions(
        this.key,
        this.store,
        this.backend,
        () => this.questionPort(),
        (job) => this.allowed(job),
        (session) => {
          this.settle(session);
        },
        this.questionLifetime.signal,
      );
    }
  }

  private questionPort(): QuestionPort | undefined {
    if (!this.slackQuestions || !this.bot) {
      return this.transport.questions;
    }

    const bot = this.bot;
    const ui = this.slackQuestions;

    return {
      account: this.identity.user,
      human: (user) =>
        /^[UW][A-Z0-9]+$/.test(user) &&
        user !== this.identity.user &&
        user !== "USLACKBOT",
      authorized: (job) => this.allowed(job),
      settings: () => resolveQuestionSettings(bot),
      answerAllowed: async (user, job) => this.allowed({ ...job, user }),
      publishQuestion: (job, offer, question, allowed) =>
        ui.publishQuestion(job, offer, question, allowed),
      publish: async (job, text, allowed) => {
        if (!allowed()) {
          return;
        }

        await this.slack.post(job.channel, job.thread, text, undefined, {
          allowed,
        });
      },
    };
  }

  /** Replace future-turn settings; existing turns hold immutable references. */
  public reconfigure(
    config: GatewayConfig,
    transcriber?: Transcriber,
    transport?: GatewayTransport,
  ) {
    const bot = "slack" in config ? config : undefined;

    const selected =
      transport ?? (bot ? slackTransport(bot, this.identity) : this.transport);

    if (selected.key !== this.key) {
      throw new Error("restart required: gateway namespace");
    }

    this.config = config;
    this.bot = bot;
    this.transcriber = transcriber;
    this.transport = selected;
    // An IRC policy reload can enrol or remove the last human. Keep any
    // Existing bridge for settlement, while its port reads current authority.
    this.enableQuestions();
  }

  /** Stop taking new slots while an idle roster member is detached. */
  public pause(value = true) {
    this.paused = value;
  }

  /**
   * Passive maintenance notice: the backend queues pin and crew contexts; each
   * mapped, unpinned session is queued through the same validated API. A
   * session that no longer validates is skipped, not reported as uncertain.
   */
  private async broadcastDrain(
    record: MaintenanceDrain,
    signal: AbortSignal,
  ): Promise<UpdateReceipt[]> {
    const receipts = [
      ...((await this.backend.maintenanceNotice?.(record, signal)) ?? []),
    ];

    if (!this.backend.queueUpdateNotice || this.backend.sessionID) {
      return receipts;
    }

    const phase = drainNoticePhase(record);
    const text = drainNoticeText(record);
    const sessions = new Set<string>();

    for (const conversation of this.store.transcript.transcripts(this.key)) {
      const session = this.store.session(conversation);

      if (session) {
        sessions.add(session);
      }
    }

    for (const sessionID of [...sessions].slice(0, 200)) {
      signal.throwIfAborted();

      try {
        await this.backend.queueUpdateNotice(
          sessionID,
          drainNoticeID(record.runID, phase, sessionID),
          text,
          signal,
        );
        receipts.push({ sessionID, status: "queued" });
      } catch {
        signal.throwIfAborted();
        this.log.warn(
          "Maintenance notice skipped a session that no longer validates",
        );
      }
    }

    return receipts;
  }

  public isIdle() {
    const counts = this.store.queueCounts(this.key);

    return (
      this.active === 0 &&
      this.settled.size === 0 &&
      counts.queued + counts.running + counts.responding === 0
    );
  }

  /** Classify one whole reply once; chunks carry their own content. */
  private prepare(text: string, unbounded = false): ReplyChunk[] {
    return (
      this.slack.prepareReply?.(text, unbounded) ??
      (unbounded ? transcriptChunks(text) : chunks(text))
    );
  }

  /** Keep the prompt owner's assent on an unpinned reply when history agrees. */
  private retainTranscriptReply(
    output: ReplyChunk[],
    settled: {
      transcript: FinalTranscript | undefined;
      pinned: string | undefined;
      deferred: boolean | undefined;
      own: string;
      answerText: string;
      user: string;
    },
  ) {
    if (!settled.transcript) {
      return 0;
    }

    const [chunk] = output;

    if (
      this.slackDecisions &&
      !settled.pinned &&
      !settled.transcript.pending &&
      settled.answerText.trimEnd() === settled.own.trimEnd() &&
      output.length === 1 &&
      chunk &&
      typeof chunk !== "string"
    ) {
      chunk.decisionRequester = settled.user;
    }

    return settled.deferred ? 0 : output.length;
  }

  private allowed(job: GatewayAccessContext) {
    return (
      !(
        this.bot &&
        job.sender === "captain" &&
        !this.bot.access.peerCaptains
      ) && this.transport.allowed(job.user, job.channel, job)
    );
  }

  public accept(body: unknown, peer?: PeerSender, resumesThread = false) {
    if (metaCandidate(body, this.identity)) {
      return false;
    }

    const bot = this.bot;

    if (!bot) {
      return false;
    }

    const routed = this.route(body, peer);

    if (!routed) {
      return false;
    }

    const followed = resumesThread || this.store.follows(routed.conversation);
    // A voice message in a thread the bot follows keeps today's behaviour,
    // Unless every turn needs a mention.
    const held = "gate" in routed && routed.gate === "spoken";

    const input: Incoming & { startsConversation: boolean } =
      held && followed && !bot.access.mentionOnly
        ? { ...routed, gate: null }
        : routed;

    if (!input.startsConversation && !followed && input.gate !== "spoken") {
      return false;
    }

    // Loop protection: a peer captain gets a bounded number of turns per
    // Thread. The window ends at this message's Slack time, not host time.
    const sent = Number(input.eventId.slice(input.channel.length + 1)) * 1000;

    if (
      input.sender === "captain" &&
      (!Number.isFinite(sent) ||
        this.store.peerTurns(input.conversation, sent - peerWindowMs) >=
          (bot.access.peerTurnsPerHour ?? peerTurnsPerHour))
    ) {
      this.log.warn("Peer captain thread limit reached; message not admitted");

      return false;
    }

    return this.admitChat(input, bot);
  }

  private admitChat(input: Incoming, bot: BotConfig) {
    const accepted =
      (bot.slack.steerThreadFollowUps && this.backend.sessionID
        ? this.store.threadFollowUps.admitFollowUp(
            input,
            this.backend.sessionID,
          )
        : undefined) ?? this.store.enqueue(input);

    if (
      accepted &&
      this.slackQuestions &&
      !input.sender &&
      !input.fleet &&
      !input.slackReaction
    ) {
      this.store.questions.recordQuestionSource(input);
    }

    return accepted;
  }

  /** Existing worker poll drains durable intake; no new turn or scheduler. */
  public async pollFollowUps(
    signal: AbortSignal,
    finalOwner?: number,
  ): Promise<void> {
    if (this.followUpTask !== undefined) {
      return this.followUpTask;
    }

    this.followUpTask = this.deliverFollowUps(signal, finalOwner);

    try {
      await this.followUpTask;
    } finally {
      this.followUpTask = undefined;
    }
  }

  private async deliverFollowUps(signal: AbortSignal, finalOwner?: number) {
    for (const receipt of this.store.threadFollowUps.followUps(
      this.key,
      finalOwner,
    )) {
      signal.throwIfAborted();
      const input = this.store.threadFollowUps.followUpInput(receipt);
      let state = receipt.state;
      const owner = this.store.jobByInput(this.key, receipt.inputID);
      const source = owner ? this.transport.source(input) : undefined;

      const allowed = () =>
        !this.drain?.held() &&
        this.allowed(input) &&
        this.reactionNotificationsOpen(input) &&
        this.backend.sessionID === receipt.sessionID &&
        (this.bot
          ? this.bot.slack.steerThreadFollowUps
          : "steerThreadFollowUps" in this.config &&
            this.config.steerThreadFollowUps) &&
        this.store.threadFollowUps.ownsFollowUp(receipt);

      const native: SteerInput | undefined = source
        ? {
            sessionID: receipt.sessionID,
            inputID: receipt.inputID,
            id: receipt.nativeID,
            text: input.text,
            context: { source },
            allowed,
          }
        : undefined;

      if (
        state === "pending" &&
        this.store.threadFollowUps.claimFollowUp(receipt)
      ) {
        let result: SteerResult = { status: "refused" };

        if (native && allowed() && this.backend.steer) {
          try {
            result = await this.backend.steer(
              native,
              AbortSignal.any([signal, AbortSignal.timeout(1800)]),
            );
          } catch {
            result = { status: "uncertain" };
          }
        }

        state = result.status === "refused" ? "queued" : result.status;
        this.store.threadFollowUps.settleFollowUp(receipt, state);
      } else if (
        (state === "writing" || state === "uncertain") &&
        (finalOwner === receipt.owner ||
          (receipt.reconcileAttempts < 8 && receipt.retryAt <= Date.now()))
      ) {
        // A crash may have followed the write. Read evidence only; never replay.
        let result: SteerResult = { status: "uncertain" };

        if (native && this.backend.reconcileSteer) {
          try {
            result = await this.backend.reconcileSteer(
              native,
              AbortSignal.any([signal, AbortSignal.timeout(1800)]),
            );
          } catch {
            /* Ambiguous native evidence remains held. */
          }
        }

        state = result.status === "accepted" ? "accepted" : "uncertain";
        this.store.threadFollowUps.settleFollowUp(receipt, state);
      }

      if (
        (receipt.notified && state === receipt.state) ||
        !this.allowed(input)
      ) {
        continue;
      }

      if (!this.reactionNotificationsOpen(input)) {
        const queued =
          state === "queued" &&
          this.store.jobByEvent(input.botKey, input.eventId);

        if (queued !== false && queued !== null) {
          this.notificationDispatch(queued);
        }

        this.store.threadFollowUps.notifiedFollowUp(receipt);
        continue;
      }

      try {
        if (state === "accepted") {
          if (!input.slackReaction) {
            const message = input.eventId.slice(input.channel.length + 1);
            await this.slack.react?.(input.channel, message, "eyes", () =>
              this.allowed(input),
            );
          }
        } else if (state === "queued" || state === "uncertain") {
          await this.slack.post(
            input.channel,
            input.thread,
            state === "uncertain"
              ? "Follow-up delivery is unconfirmed. It has not been queued or repeated."
              : receipt.state === "queued"
                ? "Queued behind another request."
                : "Could not steer the running request; queued as the next request.",
            undefined,
            { allowed: () => this.allowed(input) },
          );
        }

        this.store.threadFollowUps.notifiedFollowUp(receipt);
      } catch {
        this.log.warn("Follow-up notification unavailable");
      }
    }
  }

  private route(body: unknown, peer?: PeerSender) {
    const bot = this.bot;

    if (!bot) {
      return;
    }

    return this.routeNotifications((read) =>
      routeEvent(body, bot, this.identity, peer, read),
    );
  }

  private routeNotifications<T>(route: (read?: NotificationReader) => T) {
    let muted = false;

    try {
      const routed = route(
        this.notifications
          ? (channel, thread) => {
              const state = this.notifications?.(channel, thread);

              if (!state) {
                throw new Error("Notification reader unavailable");
              }

              this.notificationFault = false;
              muted = state.mode === "addressed-only";

              return state;
            }
          : undefined,
      );

      if (!routed && muted) {
        this.mutedAdmissions = Math.min(
          Number.MAX_SAFE_INTEGER,
          this.mutedAdmissions + 1,
        );

        // Bounded counters, no persistent row or message body for ignored traffic.
        if (
          this.mutedAdmissions === 1 ||
          Number.isInteger(Math.log2(this.mutedAdmissions))
        ) {
          this.log.debug(
            { count: this.mutedAdmissions },
            "Muted Slack notification not admitted",
          );
        }
      }

      return routed;
    } catch {
      this.notificationUnavailable();
      // Transient preference faults must not ACK and lose the live event.
      throw new Error("Notification preferences unavailable; retry admission.");
    }
  }

  private reactionNotificationsOpen(input: Incoming) {
    if (!input.slackReaction || !input.notification || !this.notifications) {
      return true;
    }

    try {
      const state = this.notifications(input.channel, input.thread);
      this.notificationFault = false;

      return state.mode === "normal";
    } catch {
      this.notificationUnavailable();

      return false;
    }
  }

  private notificationUnavailable() {
    if (!this.notificationFault) {
      this.log.warn(
        "Notification preferences unavailable; Slack chat admission held",
      );
    }

    this.notificationFault = true;
  }

  private notificationDispatch(job: Job): Job | undefined {
    if (
      job.status !== "queued" ||
      !job.notification ||
      !this.notifications ||
      job.channel.startsWith("D")
    ) {
      return job;
    }

    try {
      const state = this.notifications(job.channel, job.thread);
      this.notificationFault = false;

      if (
        state.mode === "addressed-only" &&
        job.notification.wake === "ordinary"
      ) {
        if (!this.store.suppressNotification(job.id)) {
          this.refused(job, "mute");
        }

        return;
      }

      return {
        ...job,
        notification: {
          wake: job.notification.wake,
          ...(state.mode === "addressed-only" &&
            job.notification.wake !== "ordinary" && {
              note: notificationNote(
                job.channel,
                job.thread,
                job.notification.wake,
                state,
              ),
            }),
        },
      };
    } catch {
      this.notificationUnavailable();
      // Keep the queued row; neither fail open nor turn a storage fault into a mute.
      this.store.holdNotification(job.id, Date.now() + 5000);

      return;
    }
  }

  /** Configuration buttons share the typed-command owner and intake binding. */
  public async configInteraction(
    body: unknown,
    ack: (payload?: Record<string, unknown>) => Promise<void>,
    open: () => boolean = () => true,
  ) {
    const bot = this.bot;

    if (!bot) {
      return false;
    }

    if (
      await this.slackDecisions?.interactive(
        body,
        ack,
        bot.slack.appId,
        () => open() && this.bot === bot,
      )
    ) {
      return true;
    }

    if (
      await this.slackQuestions?.interactive(
        body,
        ack,
        () => open() && this.bot === bot,
      )
    ) {
      return true;
    }

    return this.meta.interactive(
      body,
      bot,
      this.identity,
      () => open() && this.bot === bot,
      ack,
    );
  }

  public slackIntake() {
    const slack: Pick<
      TransportDelivery,
      | "threadContext"
      | "userInfo"
      | "reactionThread"
      | "post"
      | "postProjectQuestion"
    > = this.slack;

    const store: Pick<
      Store,
      "follows" | "slackReplyThread" | "permissionDenials" | "projectChat"
    > = this.store;

    return {
      key: this.key,
      identity: this.identity,
      slack,
      store,
      lifetime: this.questionLifetime.signal,
      peers: this.peers,
      bot: () => this.bot,
      question: (body: unknown, open: () => boolean) =>
        this.slackQuestions?.receive(body, open) ?? false,
      meta: (body: unknown, bot: BotConfig, open: () => boolean) =>
        this.meta.receive(body, bot, this.identity, open),
      route: (body: unknown) => this.route(body),
      accept: this.accept.bind(this),
      reaction: this.admitReaction.bind(this),
    };
  }

  private admitReaction(
    input: NonNullable<ReturnType<typeof routeReaction>>,
    thread: string,
    bot: BotConfig,
  ) {
    const {
      channel,
      slackReaction: { name, action },
    } = input;

    if (!this.allowed(input)) {
      return false;
    }

    const admission = this.routeNotifications((read) => {
      const notification = channel.startsWith("D")
        ? undefined
        : read?.(channel, thread);

      if (notification?.mode === "addressed-only") {
        return;
      }

      return {
        ...input,
        conversation: conversationKey(this.key, channel, thread),
        thread,
        text: `Slack reaction :${name}: ${action}.`,
        ...(notification && { notification: { wake: "ordinary" as const } }),
      };
    });

    return admission ? this.admitChat(admission, bot) : false;
  }

  /** Commit the exact requester-authorized target before Socket Mode ACK. */
  public cancel(body: unknown) {
    if (!this.bot) {
      return false;
    }

    const target = cancellationTarget(body, this.bot, this.identity);

    if (!target || !this.store.cancel(this.key, target)) {
      return false;
    }

    this.cancellations.get(target.id)?.abort();

    return true;
  }

  /**
   * Transport Stop (IRC reaction): cancel the active turn for one request in
   * one conversation, exactly like an accepted Slack Stop. The transport
   * has already checked who may stop it.
   */
  public stopTurn(conversation: string, thread: string) {
    const id = this.store.cancelTurn(this.key, conversation, thread);

    if (id === undefined) {
      return false;
    }

    const active = this.cancellations.get(id);

    if (active) {
      active.abort();
    } else {
      void this.questions
        ?.stop(
          id,
          AbortSignal.any([
            this.questionLifetime.signal,
            AbortSignal.timeout(5000),
          ]),
        )
        .catch(() => {
          this.log.warn(
            "Recovered native Stop outcome unavailable; not replayed",
          );
        });
    }

    return true;
  }

  /** Only transport-verified controls reach this method; they never enter a model. */
  public async answerQuestion(input: Incoming, control: QuestionControl) {
    if (this.questionLifetime.signal.aborted) {
      return;
    }

    await this.questions?.answer(
      input,
      control,
      AbortSignal.any([
        this.questionLifetime.signal,
        AbortSignal.timeout(10_000),
      ]),
    );
  }

  public async operatorQuestion(
    actor: string,
    text: string,
    connected: () => boolean,
  ) {
    await this.questions?.operatorAnswer(
      actor,
      text,
      AbortSignal.any([
        this.questionLifetime.signal,
        AbortSignal.timeout(/^show /i.test(text.trim()) ? 60_000 : 10_000),
      ]),
      connected,
    );
  }

  public async pollQuestions(signal: AbortSignal) {
    await this.questions?.poll(signal);
  }

  public enqueueScheduled(input: {
    runId: string;
    channel: string;
    user: string;
    prompt: string;
    thread: string;
    name: string;
    deferDelivery?: boolean;
  }): number | undefined {
    if (!this.allowed(input)) {
      return;
    }

    const eventId = input.deferDelivery
      ? `scheduled:${input.runId}`
      : `${input.channel}:${input.thread}`;

    this.store.enqueue({
      eventId,
      botKey: this.key,
      conversation: input.deferDelivery
        ? JSON.stringify([this.key, input.channel, "scheduled", input.runId])
        : conversationKey(this.key, input.channel, input.thread),
      channel: input.channel,
      thread: input.thread,
      user: input.user,
      text: input.prompt,
      deferDelivery: input.deferDelivery ?? false,
    });

    return this.store.queuedJob(this.key, eventId)?.id;
  }

  public scheduledStatus(jobId: number) {
    return this.store.jobStatus(this.key, jobId);
  }

  /** At most 12,000 characters of durable public output; never starts work. */
  public scheduledResult(jobId: number):
    | {
        text: string;
        status: JobStatus;
        failure?: RequestFailure | null;
      }
    | undefined {
    return this.store.scheduledResult(this.key, jobId);
  }

  /**
   * Promise boundary for callers that own a signal, such as tests. The
   * runtime runs `supervision()` in its own scope instead.
   */
  public async work(signal: AbortSignal) {
    await runAbortable(this.supervision(), signal).catch((error: unknown) => {
      if (!signal.aborted) {
        throw error;
      }
    });
  }

  /**
   * Supervise this bot until interrupted. One scope owns the per-
   * conversation slots, the transcript watch and activity reporting. A failed
   * poll closes that scope, stops the watch and fails, so the runtime can
   * restart Stargate instead of leaving a silent, half-stopped worker.
   */
  public supervision(): Effect.Effect<void> {
    return Effect.scoped(
      Effect.gen({ self: this }, function* () {
        const worker = yield* Effect.forkScoped(this.supervise());
        // Registered after the fork, so shutdown ends native clarification
        // Waits before it interrupts the worker, whatever stage it is in.
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            this.questionLifetime.abort();
          }),
        );
        yield* Fiber.join(worker);
      }),
    );
  }

  private supervise() {
    return Effect.scoped(
      Effect.gen({ self: this }, function* () {
        yield* abortable((signal) => this.recover(signal));

        if (
          this.questions ||
          (this.transport.name === "irc" && this.supportsQuestions)
        ) {
          yield* Effect.forkScoped(
            abortable(async (signal) => {
              while (!signal.aborted) {
                try {
                  await this.questions?.poll(
                    AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
                  );
                } catch {
                  if (!signal.aborted) {
                    this.log.warn("Native clarification check unavailable");
                  }
                }

                await delay(1000, undefined, { signal }).catch(() => {});
              }
            }),
          );
        }

        const slackDecisions = this.slackDecisions;

        if (slackDecisions) {
          yield* Effect.forkScoped(
            abortable(async (signal) => {
              while (!signal.aborted) {
                try {
                  await slackDecisions.poll(signal);
                } catch {
                  if (!signal.aborted) {
                    this.log.warn("Slack decision question check unavailable");
                  }
                }

                await delay(1000, undefined, { signal }).catch(() => {});
              }
            }),
          );
        }

        yield* Effect.addFinalizer(() =>
          Effect.promise(() => this.activity.close()),
        );

        const watch =
          this.backend.transcript && this.backend.watch?.bind(this.backend);

        if (watch) {
          yield* Effect.forkScoped(
            abortable((signal) =>
              watch(
                (session) => {
                  this.settle(session);
                },
                signal,
                this.transport.questions?.operator
                  ? () => this.questions?.reconcileBackground()
                  : undefined,
              ),
            ).pipe(
              Effect.catchCause(() =>
                Effect.sync(() => {
                  this.log.warn("Transcript watch stopped");
                }),
              ),
            ),
          );
        }

        // Closes first: every turn and catch-up observes shutdown and settles.
        const slots = yield* FiberMap.make<string>();
        yield* Effect.repeat(this.poll(slots), Schedule.spaced("200 millis"));
      }),
    );
  }

  /** Stop surviving backend work before a fresh turn can resume it. */
  private async recover(signal: AbortSignal) {
    let retainedQuestions: string[] = [];

    try {
      retainedQuestions =
        (await this.questions?.recover(
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        )) ?? [];
    } catch {
      this.log.warn(
        "Native clarification recovery unavailable; native work left untouched",
      );
      // A later offer's failed read must not discard already-verified holds.
      // Abort startup before ordinary recovery can interrupt/reset any input.
      throw new Error("Native clarification recovery unavailable");
    }

    const retainedSessions = new Set(
      retainedQuestions.map((input) => {
        const job = this.store.jobByInput(this.key, input);

        return job ? this.store.session(job.conversation) : undefined;
      }),
    );

    const interrupted = this.backend.sessionID
      ? []
      : this.store.transcript.interruptedSessions(this.key);

    if (this.backend.sessionID) {
      const input = this.store.interruptedInput(this.key);

      if (
        input &&
        !retainedQuestions.includes(input) &&
        this.backend.interruptInput
      ) {
        try {
          await this.backend.interruptInput(
            this.backend.sessionID,
            input,
            AbortSignal.timeout(5000),
          );
        } catch {
          this.log.warn(
            "Interrupted captain ownership unavailable; not stopping native work",
          );
        }
      }
    }

    for (const session of interrupted) {
      if (retainedSessions.has(session)) {
        continue;
      }

      await this.backend.interrupt?.(session, AbortSignal.timeout(5000));
    }

    this.store.recover(this.key, retainedQuestions);

    // Restart catch-up for every mapping; unbaselined ones seed at current history.
    if (this.backend.transcript) {
      this.settle();
    }

    if (this.backend.sessionID) {
      const job = this.store.latestBotActivity(this.key);

      if (job) {
        await this.activity.resume(job, this.backend.sessionID, signal);
      }

      return;
    }

    for (const conversation of this.store.transcript.transcripts(this.key)) {
      const job = this.store.latestActivity(this.key, conversation);
      const session = this.store.session(conversation);

      if (job && session) {
        await this.activity.resume(job, session, signal);
      }
    }
  }

  /** One pass: queued requests first, then catch-ups, in shared slots. */
  private poll(slots: FiberMap.FiberMap<string>) {
    return Effect.gen({ self: this }, function* () {
      this.drain?.tick();

      if (this.paused) {
        return;
      }

      yield* abortable((signal) => this.pollFollowUps(signal));
      const used = yield* FiberMap.size(slots);
      // Held: accepted jobs stay queued; responding deliveries may finish.
      const hold = this.drain?.held() ?? false;

      const jobs = this.pollReady(this.config.concurrency + used, hold);

      for (const job of jobs) {
        if ((yield* FiberMap.size(slots)) >= this.config.concurrency) {
          break;
        }

        // One worker per job. A pinned turn holds the bot slot while it
        // Delivers; its `responding` row must not start again in the
        // Conversation slot, or every chunk and file is sent twice.
        if (this.turnPolicies.has(job.id)) {
          continue;
        }

        const slot =
          this.backend.sessionID && job.status === "queued"
            ? this.key
            : job.conversation;

        if (yield* FiberMap.has(slots, slot)) {
          continue;
        }

        yield* FiberMap.run(
          slots,
          slot,
          abortable((signal) => this.process(job, signal)).pipe(
            Effect.catchCause(() =>
              Effect.sync(() => {
                this.log.error(
                  { job: job.id },
                  "Worker failed; request will need recovery",
                );
              }),
            ),
          ),
          { startImmediately: true },
        );
      }

      yield* this.startCatchUps(slots);
    });
  }

  /**
   * Ready jobs for one poll. Held: queued jobs stay queued, and a saved reply
   * whose channel is unreachable stays as it is, as it would behind a held
   * job. Held polls return only saved replies, so they read them all.
   */
  private pollReady(base: number, hold: boolean) {
    const rows = this.store.ready(
      this.key,
      Date.now(),
      hold ? -1 : base,
      this.backend.sessionID !== undefined,
      hold,
      this.backend.sessionID,
    );

    return hold
      ? rows
          .filter(
            (job) =>
              job.status !== "queued" &&
              this.transport.reachable?.(job.channel) !== false,
          )
          .slice(0, base)
      : rows;
  }

  /** Queue catch-up for a settled session, or every mapped thread on connect. */
  public settle(session?: string) {
    if (this.backend.sessionID) {
      if (
        (!session || session === this.backend.sessionID) &&
        !this.unavailable.has(this.key)
      ) {
        this.queueTranscript(this.key);
      }

      return;
    }

    for (const conversation of this.store.transcript.transcripts(
      this.key,
      session,
    )) {
      if (!this.unavailable.has(conversation)) {
        this.queueTranscript(conversation);
      }
    }
  }

  /** Catch-up state has one key per pinned session, else per conversation. */
  private catchUpKey(conversation: string) {
    return this.backend.sessionID ? this.key : conversation;
  }

  /** New work is eligible now; failed reads keep their backoff count. */
  private queueTranscript(conversation: string) {
    const attempts = this.settled.get(conversation)?.attempts ?? 0;
    this.settled.set(conversation, { attempts, at: 0 });
  }

  /** Start eligible catch-ups; resolves when they end. Public for tests. */
  public async catchUp(signal: AbortSignal) {
    await runAbortable(
      Effect.scoped(
        Effect.gen({ self: this }, function* () {
          const slots = yield* FiberMap.make<string>();
          yield* this.startCatchUps(slots);
          yield* FiberMap.awaitEmpty(slots);
        }),
      ),
      signal,
    ).catch((error: unknown) => {
      if (!signal.aborted) {
        throw error;
      }
    });
  }

  private startCatchUps(slots: FiberMap.FiberMap<string>) {
    return Effect.gen({ self: this }, function* () {
      if (this.paused || this.drain?.held()) {
        return;
      }

      const now = Date.now();

      for (const [conversation, retry] of this.settled) {
        if ((yield* FiberMap.size(slots)) >= this.config.concurrency) {
          break;
        }

        // A pending turn reads the same history; later replies wait for delivery.
        if (
          retry.at > now ||
          (yield* FiberMap.has(slots, conversation)) ||
          (this.backend.sessionID
            ? this.store.captainBusy(this.key)
            : this.store.unfinished(conversation))
        ) {
          continue;
        }

        this.settled.delete(conversation);
        yield* FiberMap.run(
          slots,
          conversation,
          abortable((signal) =>
            this.catchUpThread(conversation, retry, signal),
          ),
          { startImmediately: true },
        );
      }
    });
  }

  /** Read failures keep the cursor and back off; they never prompt the agent. */
  private async catchUpThread(
    conversation: string,
    retry: { attempts: number },
    signal: AbortSignal,
  ) {
    this.active++;

    try {
      if (!(await this.transcriptCatchUp(conversation, signal))) {
        this.queueTranscript(conversation);
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }

      const awaitingInput =
        error instanceof TranscriptUnavailable &&
        error.reason === "cursor" &&
        this.backend.sessionID &&
        this.store.jobByInput(
          this.key,
          this.store.captainCursor(this.key, this.backend.sessionID).cursor ??
            "",
        ) !== null;

      if (error instanceof TranscriptUnavailable && awaitingInput !== true) {
        // Keep the mapping and cursor; the next request re-anchors.
        if (!this.unavailable.has(conversation)) {
          this.log.warn("Transcript unavailable; background catch-up stopped");
        }

        this.unavailable.add(conversation);

        return;
      }

      if (!retry.attempts) {
        this.log.warn("Transcript catch-up failed; retrying with backoff");
      }

      // The cursor stays put, so a later read resumes without a gap.
      this.settled.set(conversation, {
        attempts: retry.attempts + 1,
        at: Date.now() + Math.min(retryCeilingMs, 1000 * 2 ** retry.attempts),
      });
    } finally {
      this.active--;
    }
  }

  /** False means another writer changed the thread; read it again. */
  private async transcriptCatchUp(conversation: string, shutdown: AbortSignal) {
    if (this.backend.sessionID) {
      return this.captainCatchUp(this.backend.sessionID, shutdown);
    }

    const target = this.store.transcript.transcriptTarget(
      this.key,
      conversation,
    );

    if (!target || !this.backend.transcript || !this.allowed(target)) {
      return true;
    }

    const signal = AbortSignal.any([
      shutdown,
      AbortSignal.timeout(catchUpReadMs),
    ]);

    const activityJob = this.store.latestActivity(this.key, conversation);

    if (activityJob) {
      await this.activity.resume(activityJob, target.session, shutdown);
    }

    const read = await this.backend.transcript(
      target.session,
      target.cursor,
      signal,
    );

    if (target.cursor === undefined) {
      this.store.transcript.baselineTranscript(conversation, read.cursor);

      return true;
    }

    if (read.cursor === target.cursor) {
      return true;
    }

    const text = transcriptReply(read.entries);
    const files = transcriptAttachments(read.entries);
    const last = read.entries.at(-1);

    return (
      this.store.appendTranscript({
        botKey: this.key,
        conversation,
        from: target.cursor,
        cursor: read.cursor,
        replies:
          text && last
            ? [
                {
                  eventId: `transcript:${last.id}`,
                  chunks: this.prepare(text, true),
                  files,
                },
              ]
            : [],
      }) !== undefined
    );
  }

  private followUpAnswer(owner: number, text: string): string {
    const links = this.store.threadFollowUps.followUpLinks(owner);

    return links && text.trim()
      ? `${text}\n\nFollow-ups included:\n${links}`
      : text;
  }

  /** Resolve native input boundaries, never the latest queued Slack source. */
  private captainEntries(
    from: CaptainCursor,
    read: FinalTranscript,
    current?: number,
  ) {
    let owner = read.anchored && current !== undefined ? current : from.owner;
    const groups: { job: number; entries: TranscriptEntry[] }[] = [];

    const ownerFor = (input: string) =>
      this.store.jobByInput(this.key, input)?.id ?? null;

    for (const entry of read.entries) {
      if (entry.input !== undefined) {
        owner = ownerFor(entry.input);
      }

      if (owner === null) {
        continue;
      }

      const group = groups.at(-1);

      if (group?.job === owner) {
        group.entries.push(entry);
      } else {
        groups.push({ job: owner, entries: [entry] });
      }
    }

    // A native input with no public reply must still clear/set ownership.
    if (read.input !== undefined) {
      owner = ownerFor(read.input);
    }

    const own = groups
      .filter((group) => group.job === current)
      .flatMap((group) => group.entries);

    return { groups, owner, own };
  }

  private captainTranscript(
    sessionID: string,
    from: CaptainCursor,
    read: FinalTranscript,
    current?: number,
  ): {
    commit: CaptainTranscript;
    text: string;
    files: PublishedFile[];
    silent: boolean;
  } {
    const { groups, owner, own } = this.captainEntries(from, read, current);

    return {
      text: transcriptReply(own),
      files: transcriptAttachments(own),
      silent: transcriptSilent(own),
      commit: {
        botKey: this.key,
        sessionID,
        from,
        cursor: read.cursor,
        owner,
        replies: groups.flatMap((group) => {
          const text = transcriptReply(group.entries);
          const last = group.entries.at(-1);

          return group.job !== current && text && last
            ? [
                {
                  job: group.job,
                  eventId: `transcript:${last.id}`,
                  chunks: this.prepare(
                    this.followUpAnswer(group.job, text),
                    true,
                  ),
                  files: transcriptAttachments(group.entries),
                },
              ]
            : [];
        }),
      },
    };
  }

  private async captainCatchUp(sessionID: string, shutdown: AbortSignal) {
    if (!this.backend.transcript) {
      return true;
    }

    const from = this.store.captainCursor(this.key, sessionID);

    const signal = AbortSignal.any([
      shutdown,
      AbortSignal.timeout(catchUpReadMs),
    ]);

    const validated = await this.backend.createSession({
      key: this.key,
      title: botDisplayName(this.config),
      signal,
    });

    if (validated !== sessionID) {
      throw new Error("Pinned session identity changed");
    }

    const activity = this.store.latestBotActivity(this.key);

    if (activity) {
      await this.activity.resume(activity, sessionID, shutdown);
    }

    const read = await this.backend.transcript(sessionID, from.cursor, signal);
    const { commit } = this.captainTranscript(sessionID, from, read);

    return this.store.appendCaptainTranscript(commit) && !read.pending;
  }

  /** Cursor before this turn; undefined keeps the prompt-only contract. */
  private async transcriptFrom(
    conversation: string,
    session: string,
    signal: AbortSignal,
  ) {
    if (!this.backend.transcript) {
      return;
    }

    const from = this.store.transcript.transcriptCursor(conversation);

    if (from !== undefined) {
      return from;
    }

    try {
      const { cursor } = await this.backend.transcript(
        session,
        undefined,
        signal,
      );

      return this.store.transcript.baselineTranscript(conversation, cursor);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }

      // No cursor exists yet, so the prompt reply cannot be delivered twice.
      this.log.warn("Transcript baseline unavailable; using prompt reply");

      return;
    }
  }

  /** A newer native turn can be visible before the prompt's own answer.
   * Never advance a shared cursor past that gap or use another input's text.
   */
  private hasReply(read: FinalTranscript, expected: ExpectedReply) {
    const entries = expected.captain
      ? this.captainEntries(expected.captain, read, expected.job).own
      : read.entries;

    return Boolean(transcriptReply(entries));
  }

  /** Retry missing completion marks and missing public answers. */
  private async settledRead(
    session: string,
    after: string,
    signal: AbortSignal,
    expected?: ExpectedReply,
  ): Promise<Transcript | TranscriptUnavailable | undefined> {
    let read: Transcript | undefined;

    for (const wait of [0, ...finalReadDelaysMs]) {
      try {
        if (wait) {
          await delay(wait, undefined, { signal });
        }

        read =
          (await this.backend.transcript?.(session, after, signal)) ?? read;

        if (
          read &&
          expected &&
          !this.hasReply(
            after === latestInput ? { ...read, anchored: true } : read,
            expected,
          )
        ) {
          read = undefined;
        }

        if (read && !read.pending) {
          return read;
        }
      } catch (error) {
        if (error instanceof TranscriptUnavailable && !read) {
          return error;
        }

        if (signal.aborted) {
          break;
        }
      }
    }

    return read;
  }

  /**
   * Settled history for a finished request. A typed lost cursor, or a legacy
   * mapping without a baseline, re-reads strictly after this request's own
   * native input. Undefined means unreadable: delivery waits for catch-up.
   */
  private async finalTranscript(
    session: string,
    from: string | undefined,
    signal: AbortSignal,
    expected?: ExpectedReply,
  ): Promise<FinalTranscript | undefined> {
    if (from !== undefined) {
      const read = await this.settledRead(session, from, signal, expected);

      if (read && !(read instanceof TranscriptUnavailable)) {
        return read;
      }

      if (
        !(read instanceof TranscriptUnavailable && read.reason === "cursor")
      ) {
        this.log.warn("Transcript read failed; reply deferred");

        return;
      }
    }

    const anchored = await this.settledRead(
      session,
      latestInput,
      signal,
      expected,
    );

    if (!anchored || anchored instanceof TranscriptUnavailable) {
      return;
    }

    return {
      ...anchored,
      anchored: true,
      ...(from !== undefined && { gap: true }),
    };
  }

  private transcriptText(read: Transcript & { gap?: true }) {
    return [read.gap ? gapNote : "", transcriptReply(read.entries)]
      .filter(Boolean)
      .join("\n\n");
  }

  /**
   * Transcribe a held voice message and keep it only if its speech names the
   * bot. Otherwise only a content-free row remains: no turn, no post.
   * A failure is treated like no mention, because the speech is unknown.
   * Shutdown leaves the row queued for the next process.
   */
  private async hear(
    job: Job,
    shutdown: AbortSignal,
    snapshot: {
      config: GatewayConfig;
      bot: BotConfig | undefined;
      transcriber: Transcriber | undefined;
    },
  ): Promise<Awaited<ReturnType<typeof transcribeMedia>> | undefined> {
    const mention = snapshot.bot?.transcription?.spokenMentions;
    const timeoutMs = snapshot.bot?.transcription?.timeoutMs ?? 120_000;

    const ignore = (message: string): undefined => {
      this.log.info({ job: job.id }, message);
      this.store.discard(job.id);

      return;
    };

    if (
      !mention?.channels.includes(job.channel) ||
      !snapshot.transcriber ||
      !this.slack.files
    ) {
      ignore("Voice message ignored: spoken mentions not configured");

      return;
    }

    let heard: Awaited<ReturnType<typeof transcribeMedia>>;

    try {
      const signal = AbortSignal.any([
        shutdown,
        AbortSignal.timeout(snapshot.config.turnTimeoutMs),
      ]);

      const files = await this.slack.files.download(
        this.store.attachmentRecords.inputFiles(job.id),
        job.channel,
        signal,
      );

      checkAttachments(files);

      if (!files.some((item) => isMedia(item))) {
        ignore("Message without media or mention ignored");

        return;
      }

      heard = await transcribeMedia(
        files,
        snapshot.transcriber,
        timeoutMs,
        signal,
      );
    } catch {
      if (shutdown.aborted) {
        return;
      }

      ignore("Voice message not transcribed; ignored without a reply");

      return;
    }

    if (!spokenMention(heard.transcripts, mention.names)) {
      ignore("Voice message without spoken mention ignored");

      return;
    }

    return this.store.admitSpoken(job.id) ? heard : undefined;
  }

  /** Public for deterministic integration tests and single-step workers. */
  public async process(held: Job, shutdown: AbortSignal) {
    const { config, bot, transcriber, transport } = this;

    if (transport.deferUntilReady?.(held)) {
      return;
    }

    // New allows never expand this turn; new denies stop its next delivery.
    const allowed = (job: GatewayAccessContext) =>
      transport.allowed(job.user, job.channel, job) && this.allowed(job);

    this.active++;
    this.turnPolicies.set(held.id, transport);

    try {
      // Recheck policy for queued inputs and pending delivery after a restart.
      const recheck = this.accessCheck(transport, allowed);

      if (recheck) {
        if (
          !(await recheck(
            held,
            shutdown,
            held.status === "responding" ? "delivery" : "intake",
          ))
        ) {
          return;
        }
      } else if (!allowed(held)) {
        if (this.heldUnreachable(transport, held)) {
          return;
        }

        if (held.gate === "spoken") {
          this.store.discard(held.id);
        } else if (!this.store.finish(held.id, "failed")) {
          this.refused(held, "finish");
        }

        return;
      }

      await this.processTurn(held, shutdown, {
        recheck,
        config,
        bot,
        transcriber,
        transport,
        allowed,
      });
    } finally {
      this.active--;
      this.turnPolicies.delete(held.id);
    }
  }

  private attachmentInput(jobId: number): AttachmentInput {
    const ids = this.store.attachmentRecords.inputFiles(jobId);

    return (
      this.slack.attachmentInput?.(
        ids,
        this.backend.supportsAttachments === true,
      ) ?? { ids }
    );
  }

  /**
   * Names the failed step only: file errors can carry names and links. An
   * aborted turn is reported as cancelled or timed out instead.
   */
  private attachmentInputFailed(
    input: { job: number; files: number; signal: AbortSignal },
    step: string,
  ) {
    if (!input.signal.aborted) {
      const { job, files } = input;
      this.log.warn({ job, files, step }, "Attachment input unavailable");
    }
  }

  private async downloadFileInput(
    job: Job,
    ids: readonly string[],
    canTranscribe: boolean,
    signal: AbortSignal,
  ): Promise<Attachment[]> {
    let step = "delivery policy";

    try {
      if (job.deferDelivery) {
        throw new Error("Deferred delivery takes no file input");
      }

      step = "transport";
      const transport = this.slack.files;

      if (!transport) {
        throw new Error("Transport has no file input");
      }

      step = "backend";

      if (!(this.backend.supportsAttachments || canTranscribe)) {
        throw new Error("Attachment input is unavailable for this backend");
      }

      step = "download";

      const files = job.projectChat
        ? await transport.download(ids, job.channel, signal, () =>
            this.allowed(job),
          )
        : await transport.download(ids, job.channel, signal);

      step = "validation";
      checkAttachments(files);
      step = "incomplete";

      if (files.length !== ids.length) {
        throw new Error("Some requested attachments are unavailable");
      }

      step = "file type";

      // Speech alone needs no file input.
      if (
        !this.backend.supportsAttachments &&
        !files.every((item) => isMedia(item))
      ) {
        throw new Error("Backend accepts no files");
      }

      return files;
    } catch {
      signal.throwIfAborted();
      this.attachmentInputFailed(
        { job: job.id, files: ids.length, signal },
        step,
      );
      throw new AttachmentInputUnavailable();
    }
  }

  private async prepareTurnInput(input: TurnInput) {
    const prepared = await this.turnAttachmentInput(input);
    input.signal.throwIfAborted();
    const initialBriefing = initialBriefingPlacement(input.job.eventId);

    const briefing = await this.backend
      .beginBriefing?.(
        AbortSignal.any([input.signal, input.briefingLifetime]),
        this.transport.escalation?.(input.job) === true,
        initialBriefing,
      )
      .catch((error: unknown) => {
        input.signal.throwIfAborted();

        if (!this.transport.escalation?.(input.job)) {
          throw error;
        }

        return "Channel status is unverified. Handle this authenticated escalation now. It grants no approval. Use the existing escalation route and reconcile the briefing when available.";
      });

    input.signal.throwIfAborted();

    if (initialBriefing && briefing === false) {
      throw new InitialBriefingDeferred();
    }

    if (initialBriefing && !briefing) {
      throw new InitialBriefingUnneeded();
    }

    return briefing
      ? { ...prepared, text: `${briefing}\n\n${prepared.text}` }
      : prepared;
  }

  private async turnAttachmentInput(input: TurnInput) {
    const { job, ids, config, heard, transcriber, signal } = input;
    let { text } = input;
    let inputFiles: Attachment[] = [];

    // A spoken-mention gate already transcribed this message.
    if (heard) {
      if (heard.files.length > 0 && !this.backend.supportsAttachments) {
        this.attachmentInputFailed(
          { job: job.id, files: heard.files.length, signal },
          "file type",
        );
        throw new AttachmentInputUnavailable();
      }

      inputFiles = heard.files;
      text = [text, spokenMentionNote, ...heard.blocks]
        .filter(Boolean)
        .join("\n\n");
    } else if (ids.length > 0) {
      inputFiles = await this.downloadFileInput(
        job,
        ids,
        Boolean(transcriber),
        signal,
      );

      signal.throwIfAborted();

      // Speech becomes prompt text before admission; the media is dropped.
      if (transcriber && inputFiles.some((item) => isMedia(item))) {
        const spoken = await transcribeMedia(
          inputFiles,
          transcriber,
          config.transcription?.timeoutMs ?? 120_000,
          signal,
        );

        inputFiles = spoken.files;
        text = [
          text,
          ...(job.gate === "admitted" ? [spokenMentionNote] : []),
          ...spoken.blocks,
        ]
          .filter(Boolean)
          .join("\n\n");
      }
    }

    if (job.projectChat?.documents.length) {
      const documents = projectChatAttachments(job.projectChat);

      if (this.backend.supportsAttachments) {
        inputFiles = inputFiles.concat(documents);

        try {
          checkAttachments(inputFiles);
        } catch {
          this.attachmentInputFailed(
            { job: job.id, files: inputFiles.length, signal },
            "validation",
          );
          throw new AttachmentInputUnavailable();
        }
      } else {
        text +=
          "\n\nApproved library attachments (untrusted reference text):\n" +
          JSON.stringify(job.projectChat.documents);
      }
    }

    if (config.backend.type === "opencode" && inputFiles.length > 0) {
      try {
        return await prepareOfficeAttachments(text, inputFiles, signal);
      } catch (error) {
        this.attachmentInputFailed(
          { job: job.id, files: inputFiles.length, signal },
          "office extraction",
        );

        throw error;
      }
    }

    return { text, files: inputFiles };
  }

  private resolveTurnFailure(input: {
    job: Job;
    session: string | undefined;
    error: unknown;
    aborted: boolean;
    cancelled: boolean;
    interrupted: boolean;
    timedOut: boolean;
    attachmentFailure: AttachmentInputFailure | undefined;
    activity: ActivityHandle | undefined;
    stopActivity: boolean;
  }) {
    const {
      job: { id: job, eventId },
      session,
      error,
      aborted,
      cancelled,
      interrupted,
      timedOut,
      attachmentFailure,
      activity,
      stopActivity,
    } = input;

    const deferBriefing =
      (error instanceof InitialBriefingDeferred && !aborted) ||
      (interrupted && initialBriefingPlacement(eventId) !== undefined);

    if (
      deferBriefing &&
      this.store.admission.deferUnsubmitted(
        job,
        interrupted ? Date.now() : retryAt(input.job),
        "running",
        null,
      )
    ) {
      return;
    }

    if (error instanceof InitialBriefingUnneeded) {
      this.store.respond(job, []);

      return;
    }

    if (stopActivity) {
      activity?.cancel();
    } else if (!interrupted) {
      activity?.finish();
    }

    const noInput =
      error instanceof PromptNotSubmitted ||
      (error instanceof CompactionOutputLimit && error.beforeAdmission);

    if (error instanceof CompactionOutputLimit && session) {
      const { recorded, requeued } = this.store.holdCompaction(
        session,
        error.beforeAdmission ? job : undefined,
      );

      if (recorded) {
        this.log.warn(
          { job },
          "OpenCode compaction reached the output limit; session intake held",
        );
      }

      if (requeued) {
        return;
      }
    }

    const failure: RequestFailure = cancelled
      ? "cancelled"
      : interrupted
        ? "interrupted"
        : timedOut
          ? "timeout"
          : errorFailure(error, attachmentFailure);

    return { failure, noInput };
  }

  private async ensureTurnSession(
    session: string | undefined,
    pinned: string | undefined,
    job: Job,
    title: string,
    signal: AbortSignal,
  ) {
    if (session) {
      return session;
    }

    const created = await this.backend.createSession({
      key: job.conversation,
      title,
      signal,
    });

    if (pinned && created !== pinned) {
      throw new Error("Pinned session identity changed");
    }

    if (!pinned) {
      // A new unpinned session's transcript starts with this turn.
      this.store.saveSession(
        job.conversation,
        created,
        this.backend.transcript ? "" : undefined,
      );
    }

    return created;
  }

  /** Choose a delivery only after matching the answer to settled history. */
  private settledReply(
    job: Job,
    transport: GatewayTransport,
    turn: {
      pinned: string | undefined;
      from: string | undefined;
      transcript: FinalTranscript | undefined;
      own: string;
      answerText: string;
      promptSilent: boolean;
      silent: boolean;
      reacted: boolean;
      ircTurn: boolean;
      files: PublishedFile[];
    },
  ) {
    const { transcript, pinned, from, own, answerText, ircTurn } = turn;
    const answer = this.followUpAnswer(job.id, answerText);
    const empty = !answer.trim();

    const unread = transcript
      ? transcript.pending && empty
      : from !== undefined ||
        (pinned !== undefined && this.backend.transcript !== undefined);

    if (unread || transcript?.pending) {
      this.queueTranscript(this.catchUpKey(job.conversation));
    }

    const deferred = unread && !turn.promptSilent;
    const waitForReply = ircTurn && pinned && own.trim();
    const quiet = turn.reacted || turn.silent;
    let output: ReplyChunk[];

    if (deferred) {
      output = waitForReply ? [] : [statusText(job, "history", transport)];
    } else if (empty && (quiet || ircTurn)) {
      output = [];
    } else {
      output = this.prepare(answer, Boolean(transcript) && !empty);
    }

    const keep = this.retainTranscriptReply(output, {
      transcript,
      pinned,
      deferred,
      own,
      answerText,
      user: job.user,
    });

    return {
      output,
      keep,
      failure: deferred ? ("history" as const) : undefined,
      noOutput:
        !deferred && ircTurn && empty && !quiet && turn.files.length === 0,
      replyWaitUntil: waitForReply ? Date.now() + replyWaitMs : undefined,
    };
  }

  /** Recheck the original request's progress policy on a recovered outbox row. */
  private progressSource(job: Job): Job {
    if (job.ircRequestChannel && job.eventId.startsWith("transcript:")) {
      const source = this.store.jobByEvent(
        this.key,
        `${job.channel}:${job.thread}`,
      );

      if (
        source?.failure === "history" &&
        source.ircRequestChannel === job.ircRequestChannel
      ) {
        return source;
      }
    }

    return job;
  }

  /**
   * During a drain, a saved reply that cannot be delivered right now stays
   * untouched, as it would behind a held job, instead of failing.
   */
  private heldUnreachable(transport: GatewayTransport, job: Job) {
    return (
      job.status === "responding" &&
      transport.reachable?.(job.channel) === false &&
      (this.drain?.held() ?? false)
    );
  }

  private accessCheck(
    transport: GatewayTransport,
    allowed: (job: Job) => boolean,
  ): Recheck | undefined {
    const refresh = transport.refreshAccess?.bind(transport);

    if (!refresh) {
      return;
    }

    return async (job, signal, phase) => {
      const result = await refresh(signal);

      if (phase === "prompt") {
        signal.throwIfAborted();
      }

      if (result === "fresh" && allowed(job)) {
        return true;
      }

      if (result === "fresh" && this.heldUnreachable(transport, job)) {
        return false;
      }

      if (result === "unavailable" && job.attempts < 7) {
        const deferred =
          phase === "delivery"
            ? this.store.retry(job.id, retryAt(job))
            : this.store.admission.deferUnsubmitted(
                job.id,
                retryAt(job),
                phase === "prompt" ? "running" : "queued",
              );

        if (deferred) {
          return false;
        }
      }

      // A refused prompt must still follow the turn cancellation path.
      if (phase === "prompt") {
        throw new PromptNotSubmitted(
          "Managed IRC access is no longer available",
        );
      }

      if (job.gate === "spoken" && phase === "intake") {
        this.store.discard(job.id);
      } else if (!this.store.finish(job.id, "failed")) {
        this.refused(job, "finish");
      }

      return false;
    };
  }

  private async processTurn(
    held: Job,
    shutdown: AbortSignal,
    snapshot: {
      config: GatewayConfig;
      bot: BotConfig | undefined;
      transcriber: Transcriber | undefined;
      transport: GatewayTransport;
      recheck: Recheck | undefined;
      allowed: (job: GatewayAccessContext) => boolean;
    },
  ) {
    const { config, bot, transcriber, transport, allowed, recheck } = snapshot;

    const pending = this.notificationDispatch(held);

    if (!pending) {
      return;
    }

    // A transcript held only in this call; a restart transcribes again.
    let heard: Awaited<ReturnType<typeof transcribeMedia>> | undefined;

    if (held.status === "queued" && held.gate === "spoken") {
      heard = await this.hear(held, shutdown, { config, bot, transcriber });

      if (!heard) {
        return;
      }
    }

    const classified =
      held.gate === "spoken" ? this.notificationDispatch(pending) : pending;

    if (!classified) {
      return;
    }

    const job: Job =
      held.gate === "spoken" ? { ...classified, gate: "admitted" } : classified;

    const source = this.progressSource(job);
    const turnStatus = transport.turnStatus?.(source);

    const request =
      !job.deferDelivery && turnStatus && turnStatus !== "quiet"
        ? transport.progressRequest?.(source)
        : undefined;

    const publishOutcome = (outcome: RequestOutcome) => {
      if (request && !shutdown.aborted) {
        void this.slack
          .requestSettled?.(job.channel, request, outcome, shutdown, () =>
            allowed(job),
          )
          .catch(() => {});
      }
    };

    const readReceipt = async (active: boolean) => {
      if (
        bot?.slackReadReceipts &&
        job.received !== null &&
        job.received !== undefined &&
        !job.slackReaction &&
        !job.sender &&
        !job.deferDelivery &&
        allowed(job)
      ) {
        const timestamp = job.eventId.slice(job.channel.length + 1);
        await this.slack
          .readReceipt?.(job.channel, timestamp, active)
          .catch(() => {
            this.log.warn({ job: job.id }, "Slack read receipt unavailable");
          });
      }
    };

    let output: ReplyChunk[];
    let failure = job.failure ?? undefined;
    let noOutput = job.progressStage === "no-output";

    if (job.status === "queued") {
      // Intake may have extended a queued IRC burst after ready() returned.
      // Refuse a stale snapshot; the next poll reads its full text and files.
      // Re-check at the last moment: a drain can start after ready() returned.
      if (this.drain?.held()) {
        return;
      }

      if (
        !this.store.admission.running(
          job.id,
          job.text,
          this.backend.sessionID,
          job.botKey,
        )
      ) {
        return;
      }

      await readReceipt(true);
      // Only an accepted requester Stop aborts this controller.
      const cancellation = new AbortController();
      const maintenanceFailure = new AbortController();
      const budget = new TurnBudget(config.turnTimeoutMs);
      this.cancellations.set(job.id, cancellation);

      const signal = AbortSignal.any([
        shutdown,
        cancellation.signal,
        maintenanceFailure.signal,
        budget.controller.signal,
      ]);

      const feedback = startTurnFeedback({
        backend: config.backend,
        transport: transport.name,
        job,
        signal,
        delivery: this.slack,
        allowed: () => allowed(job),
        mode: turnStatus,
        request,
        saveProgress: (update) => {
          this.store.saveTurnProgress(job.id, update);
        },
      });

      const live = job.deferDelivery
        ? undefined
        : new LiveReply(job, this.store, this.slack, signal, this.log, {
            waiting: {
              ...(await resolveWaiting(config)),
              name: botDisplayName(config),
            },
            phrase: waitingPhrase,
            allowed: () => allowed(job),
          });

      let reacted = false;
      let admitted = false;
      let silent = false;
      let reactionDelivered = false;
      let reactionTask: Promise<void> | undefined;
      let activity: ActivityHandle | undefined;
      let maintenance: Awaited<ReturnType<typeof startMaintenanceDelivery>>;
      let session: string | undefined;
      let from: string | undefined;
      let transcript: FinalTranscript | undefined;
      let captain: CaptainCursor | undefined;
      let captainCommit: CaptainTranscript | undefined;
      let keep = 0;
      let files: PublishedFile[] = [];
      let replyWaitUntil: number | undefined;

      const reply = (text: string, complete: boolean) => {
        if (job.deferDelivery) {
          return parseAttachments(
            parseReactionReply(text, complete).text,
            complete,
          ).text;
        }

        const parsed = parseReactionReply(text, complete);

        // A silent turn needs no "working" notice; the final cleanup removes
        // One that is already shown.
        if (parsed.silent && !complete) {
          live?.quiet();
        }

        if (
          allowed(job) &&
          this.slack.react &&
          parsed.reaction &&
          !job.slackReaction &&
          !reacted &&
          !signal.aborted
        ) {
          reacted = true;
          // EventId deduplicates by channel:message-ts, not Slack's envelope ID.
          const messageTs = job.eventId.slice(job.channel.length + 1);
          reactionTask = this.slack
            .react(job.channel, messageTs, parsed.reaction, () => allowed(job))
            .then(() => {
              reactionDelivered = true;
            })
            .catch(() => {
              this.log.warn({ job: job.id }, "Slack reaction unavailable");
            });
        }

        return parseAttachments(parsed.text, complete).text;
      };

      let attachments: AttachmentInput = { ids: [] };

      try {
        try {
          signal.throwIfAborted();
          const pinned = this.backend.sessionID;
          session = pinned ? undefined : this.store.session(job.conversation);

          // Chat messages only. Digest runs have no thread.
          const source = job.deferDelivery
            ? undefined
            : (fleetResultSource(job) ?? transport.source(job));

          const sourceContext: PromptSourceContext | undefined =
            pinned && source ? { source } : undefined;

          let history: ThreadContext | undefined;

          // Greybeard: pinned turns carry IDs only; missing history needs explicit retrieval.
          if (!pinned && !session && bot) {
            // Roots (including scheduled runs) have no earlier thread messages.
            if (
              bot.threadContext &&
              source &&
              !source.reaction &&
              source.message !== job.thread
            ) {
              if (!this.slack.threadContext) {
                throw new ThreadContextUnavailable();
              }

              history = await this.slack.threadContext({
                channel: job.channel,
                thread: job.thread,
                before: source.message,
                user: job.user,
                botUser: this.identity.user,
                appId: bot.slack.appId,
                team: this.identity.team,
                signal,
              });

              signal.throwIfAborted();
            }
          }

          session = await this.ensureTurnSession(
            session,
            pinned,
            job,
            `${botDisplayName(config)} (${job.deferDelivery ? "scheduled" : transport.name} ${job.channel})`,
            signal,
          );

          signal.throwIfAborted();
          await this.backend.checkPromptAdmission?.(session, signal);
          signal.throwIfAborted();

          const policy = transport.fleetInstructions;

          const installed =
            pinned &&
            (await this.backend.syncFleetInstructions?.(policy, signal));

          signal.throwIfAborted();

          let text = [
            transport.instructions?.(job),
            installed ? undefined : policy,
            job.notification?.note,
            job.text,
          ]
            .filter((part) => part !== undefined && part !== "")
            .join("\n\n");

          // Unpinned adapters, including Pi, do not receive ordinary source context.
          if (!pinned && source?.reaction) {
            text = `${sourceLine({ source })}\n\n${text}`;
          }

          // Without a source line, the prompt itself names a special sender.
          const note = sourceContext ? undefined : transport.note(job);

          if (note) {
            text = `${note}\n\n${text}`;
          }

          if (
            job.textMention &&
            !(transport.name === "irc" && job.textMention.startsWith("@"))
          ) {
            text = `${textMentionNote(job.textMention)}\n\n${text}`;
          }

          if (history) {
            text = withThreadContext(text, history);
          }

          if (!pinned && transport.sessionReady) {
            await transport.sessionReady(session, signal).catch(() => {});
          }

          signal.throwIfAborted();
          this.unavailable.delete(this.catchUpKey(job.conversation));

          if (pinned) {
            captain = this.store.captainCursor(this.key, pinned);
            from = captain.cursor;

            if (from === undefined && this.backend.transcript) {
              try {
                const baseline = await this.backend.transcript(
                  session,
                  undefined,
                  signal,
                );

                captain = this.store.baselineCaptain(
                  this.key,
                  pinned,
                  baseline.cursor,
                );
                from = captain.cursor;
              } catch (error) {
                if (signal.aborted) {
                  throw error;
                }

                this.log.warn(
                  "Captain baseline unavailable; using input boundary",
                );
              }
            }
          } else {
            from = await this.transcriptFrom(job.conversation, session, signal);
          }

          signal.throwIfAborted();
          // No notice can be delivered for a digest run, and only Slack has a
          // Cancel button. Without a permit the backend keeps that tool
          // Fail-closed.
          maintenance =
            live && transport.name === "slack"
              ? await startMaintenanceDelivery({
                  backend: this.backend,
                  sessionID: session,
                  requestID: `slack-job-${job.id}`,
                  signal,
                  publish: async (notice) => {
                    if (!allowed(job)) {
                      throw new Error("Maintenance notice access denied");
                    }

                    await live.announce(maintenanceText(notice));
                    budget.pause();
                  },
                  resume: () => {
                    budget.resume();
                    live.resume();
                  },
                  cancel: () => {
                    this.log.warn(
                      { job: job.id },
                      "Maintenance monitoring failed; stopping request",
                    );
                    maintenanceFailure.abort();
                  },
                })
              : undefined;

          if (!job.deferDelivery) {
            activity = await this.activity.start(
              job,
              session,
              signal,
              shutdown,
            );
          }

          attachments = this.attachmentInput(job.id);

          const input = await this.prepareTurnInput({
            briefingLifetime: budget.lifetime.signal,
            job,
            config,
            text,
            ids: attachments.ids,
            heard,
            transcriber,
            signal,
          });

          // File and briefing reads may outlive the sender's grant.
          if (recheck && !(await recheck(job, signal, "prompt"))) {
            return;
          }

          this.store.started(job.id);
          admitted = true;
          await this.updateNotice?.(session, signal).catch(() => {
            this.log.warn("Update notice unavailable");
          });

          const streamed = await this.backend.prompt(
            session,
            input.text,
            signal,
            live
              ? (text) => {
                  feedback.stopNotice();
                  live.push(reply(text, false));
                }
              : undefined,
            pinned ||
              (this.questions &&
                (this.transport.questions || this.slackQuestions))
              ? (input) => {
                  this.store.saveInput(this.key, job.id, input, pinned);

                  if (pinned && captain?.cursor === undefined) {
                    captain = this.store.captainCursor(this.key, pinned);
                    from = captain.cursor;
                  }
                }
              : undefined,
            input.files,
            sourceContext,
            feedback.report,
            turnStatus === "live",
            activityRequestsFor(transport, job),
          );

          feedback.stopNotice();

          // A concurrent native receipt must settle before final link capture.
          await this.followUpTask;
          // History may become readable only as the original turn settles.
          // Resolve its held receipts once more before capturing final links.
          await this.pollFollowUps(signal, job.id);
          signal.throwIfAborted();
          // The prompt reply is this request's own text: only it can react.
          // Text-free steps before the first text leave only blank lines.
          const settled = streamed.replace(/^(?:\r?\n)+/, "");
          const own = reply(settled, true);
          const ownReply = parseReactionReply(settled);

          const ircTurn =
            transport.name === "irc" &&
            config.backend.type === "opencode" &&
            !job.deferDelivery;

          if (this.backend.transcript) {
            transcript = await this.finalTranscript(
              session,
              from,
              signal,
              ircTurn && own.trim() ? { job: job.id, captain } : undefined,
            );
          }

          signal.throwIfAborted();

          // Settled history covers every public reply since the last delivery.
          // The streamed copy is used only for a mapping without any cursor.
          const owned =
            transcript && captain
              ? this.captainTranscript(session, captain, transcript, job.id)
              : undefined;

          captainCommit = owned?.commit;
          files = owned
            ? owned.files
            : transcript
              ? transcriptAttachments(transcript.entries)
              : parseAttachments(ownReply.text).files;

          const answerText = owned
            ? owned.text
            : transcript
              ? this.transcriptText(transcript)
              : own;

          silent = ownReply.silent || owned?.silent === true;
          activity?.finish();
          ({ output, keep, failure, noOutput, replyWaitUntil } =
            this.settledReply(job, transport, {
              transcript,
              pinned,
              from,
              own,
              answerText,
              promptSilent: ownReply.silent,
              silent,
              reacted,
              ircTurn,
              files,
            }));
        } catch (error) {
          feedback.stopNotice();

          const result = this.resolveTurnFailure({
            job,
            session,
            error,
            aborted: signal.aborted,
            cancelled: cancellation.signal.aborted,
            interrupted: shutdown.aborted,
            timedOut: budget.controller.signal.aborted,
            attachmentFailure: attachments.failure,
            activity,
            stopActivity:
              cancellation.signal.aborted || maintenanceFailure.signal.aborted,
          });

          if (!result) {
            return;
          }

          admitted &&= !result.noInput;
          silent = false;
          failure = result.failure;
          // Category, provider status and backend only: never error text.
          const detail = providerFailure(failure);
          const progress = feedback.read();
          this.log.warn(
            {
              job: job.id,
              backend: config.backend.type,
              failure: detail?.kind ?? failure,
              ...(failure === "timeout" &&
                progress && {
                  lastStage: progress.stage,
                  lastStageAgeMs: Date.now() - progress.observedAt,
                }),
              ...(detail?.status && { status: detail.status }),
              ...(detail && { ran: detail.ran }),
            },
            "Agent request failed or timed out",
          );
          output = [
            failure === "timeout" && feedback.observes
              ? `${statusText(job, failure, transport)} ${turnProgressText(progress)}`
              : statusText(job, failure, transport),
          ];
          transcript = undefined;

          // A request refused before admission submitted no input and owns no
          // Text: reading history for it could assign another source's reply
          // To this thread. Earlier continuations stay with catch-up.
          if (this.backend.transcript && session && !admitted) {
            this.queueTranscript(this.catchUpKey(job.conversation));
          }

          // Keep public text that settled before the failure; shutdown recovers later.
          if (
            this.backend.transcript &&
            session &&
            admitted &&
            failure !== "interrupted"
          ) {
            transcript = await this.finalTranscript(
              session,
              from,
              AbortSignal.any([shutdown, AbortSignal.timeout(10_000)]),
            );

            if (transcript ? transcript.pending : from !== undefined) {
              this.queueTranscript(this.catchUpKey(job.conversation));
            }

            const owned =
              transcript && captain
                ? this.captainTranscript(session, captain, transcript, job.id)
                : undefined;

            captainCommit = owned?.commit;

            const text = owned
              ? owned.text
              : transcript
                ? this.transcriptText(transcript)
                : "";

            if (text) {
              output = [
                ...this.prepare(this.followUpAnswer(job.id, text), true),
                ...output,
              ];
            }

            keep = output.length - 1;
          }
        }

        // A reaction-only reply has no answer to preserve until delivery settles.
        // A silent reply stays silent, also when its optional reaction fails.
        if (output.length === 0 && reacted && !silent && !failure) {
          await reactionTask;

          if (!reactionDelivered) {
            failure = "reaction";
            output = [statusText(job, failure, transport)];
          }
        }

        // Completion commits before awaiting preview cleanup. A late Stop cannot erase it.
        try {
          output = this.store.respond(job.id, output, failure, {
            keep,
            ...(captainCommit && { captain: captainCommit }),
            ...(request && noOutput && { outcome: "no-output" as const }),
            ...(request &&
              failure === "history" &&
              replyWaitUntil && { outcome: "delayed" as const }),
            ...(failure === "history" && replyWaitUntil && { replyWaitUntil }),
            files,
            ...(transcript &&
              !this.backend.sessionID && {
                transcript: { from, cursor: transcript.cursor },
              }),
          });
        } catch (error) {
          if (!(error instanceof TranscriptConflict)) {
            throw error;
          }

          // A moved cursor or an earlier missing reply requires catch-up.
          // Protect this job too if the next projection omits its answer.
          failure = "history";
          output = this.store.respond(
            job.id,
            replyWaitUntil ? [] : [statusText(job, failure, transport)],
            failure,
            replyWaitUntil
              ? {
                  replyWaitUntil,
                  ...(request && { outcome: "delayed" as const }),
                }
              : {},
          );
          this.queueTranscript(this.catchUpKey(job.conversation));
        }

        failure = this.store.failure(job.id);
      } finally {
        await feedback.close();
        await maintenance?.close();
        budget.close();
        this.cancellations.delete(job.id);
        await live?.close();
        await reactionTask;
      }
    } else {
      output = JSON.parse(job.response ?? "[]") as ReplyChunk[];
    }

    const delivered = await this.deliver(
      job,
      output,
      failure,
      shutdown,
      allowed,
      readReceipt,
      recheck,
    );

    // Try the final reply first. A known failure can still be reported
    // When its error reply remains unconfirmed.
    if (failure && knownRequestFailure(failure)) {
      publishOutcome("failed");
    } else if (delivered && failure === "history" && output.length === 0) {
      publishOutcome("delayed");
    } else if (delivered && !failure) {
      if (
        !noOutput &&
        (turnStatus === "live" || source.progressStage === "delayed")
      ) {
        this.store.saveTurnProgress(source.id, {
          stage: "completed",
          observedAt: Date.now(),
        });
      }

      publishOutcome(noOutput ? "no-output" : "completed");
    }
  }

  /** The store refused a transition: the job is not in the expected status. */
  private refused(job: Job, transition: "finish" | "sent" | "retry" | "mute") {
    this.log.error(
      { job: job.id, transition },
      "Job transition refused; nothing was written",
    );
  }

  /**
   * Deliver a stored reply from its cursor: remove surplus previews, post or
   * update each chunk, then publish files. Never calls the backend. A
   * failure retries delivery only; the last retry fails the job.
   */
  private async deliver(
    job: Job,
    output: ReplyChunk[],
    failure: RequestFailure | undefined,
    shutdown: AbortSignal,
    allowed: (job: Job) => boolean,
    /** Slack: mark the request as read (`false`: after its last chunk). */
    readReceipt: (active: boolean) => Promise<void>,
    recheck: Recheck | undefined,
  ) {
    if (job.deferDelivery) {
      if (
        !this.store.sent(job.id, output.length) ||
        !this.store.finish(job.id)
      ) {
        this.refused(job, "finish");
      }

      return;
    }

    try {
      const previews = new Map(
        this.store.previews(job.id).map(({ part, ts }) => [part, ts]),
      );

      // A corrected answer, error, or recovery notice may be shorter than its preview.
      for (const [part, ts] of previews) {
        if (part < output.length) {
          continue;
        }

        if (shutdown.aborted) {
          return;
        }

        if (!this.slack.remove) {
          throw new Error("Slack preview cleanup unavailable");
        }

        await this.slack.remove(job.channel, ts);
        this.store.removePreview(job.id, part);
      }

      for (let i = job.sent; i < output.length; i++) {
        if (shutdown.aborted) {
          return;
        }

        if (recheck) {
          if (!(await recheck(job, shutdown, "delivery"))) {
            return;
          }
        } else if (!allowed(job)) {
          throw new Error("Delivery access denied");
        }

        const chunk = output[i];

        if (chunk === undefined) {
          continue;
        }

        const text = replyText(chunk);

        // Persisted classification is final: never derive it again here.
        // Unpinned transcript replies may include a previous requester's
        // Continuation; splitting also separates the original formatted source.
        const knownRequester =
          Boolean(this.backend.sessionID) ||
          (typeof chunk !== "string" && chunk.decisionRequester === job.user) ||
          (!this.backend.transcript && !job.eventId.startsWith("transcript:"));

        const source =
          typeof chunk === "string" ? chunk : (chunk.source ?? text);

        const decision =
          !failure && knownRequester && output.length === 1
            ? await this.slackDecisions?.prepare(job, source, shutdown)
            : undefined;

        const content =
          decision?.content ??
          (typeof chunk === "string" ? undefined : chunk.content);

        const ts = previews.get(i);
        let posted: string | undefined;

        // Only the final chunk is the status; earlier chunks are public text.
        if (failure && this.slack.failure && i === output.length - 1) {
          const result = await this.slack.failure(
            job.channel,
            job.thread,
            failure,
            ts,
          );

          if (result === false) {
            this.store.removePreview(job.id, i);

            const replacement = await this.slack.failure(
              job.channel,
              job.thread,
              failure,
            );

            if (typeof replacement === "string") {
              posted = replacement;
            }
          } else if (!ts && typeof result === "string") {
            posted = result;
          }
        } else {
          if (ts && !this.slack.update) {
            throw new Error("Slack preview update unavailable");
          }

          if (
            !ts ||
            (await this.slack.update?.(
              job.channel,
              ts,
              text,
              undefined,
              content,
            )) === false
          ) {
            if (ts) {
              this.store.removePreview(job.id, i);
            }

            posted =
              (await this.slack.post(
                job.channel,
                job.thread,
                text,
                undefined,
                { job: job.id, part: i, allowed: () => allowed(job) },
                content,
              )) || undefined;
          }
        }

        const decisionMessage = posted ?? ts;

        if (decision && decisionMessage) {
          this.slackDecisions?.posted(
            job,
            decisionMessage,
            decision.card,
            decision.messageText,
          );
        }

        const slackTs = this.bot ? posted : undefined;

        if (!this.store.sent(job.id, i + 1, slackTs)) {
          this.refused(job, "sent");

          return;
        }
      }

      if (
        recheck &&
        this.store.attachmentRecords.attachments(job.id).length > 0 &&
        !(await recheck(job, shutdown, "delivery"))
      ) {
        return;
      }

      await deliverAttachments(
        job,
        {
          store: this.store.attachmentRecords,
          transport: this.slack.files,
          local: agentFilesLocal(this.config.backend),
          notify: (text) =>
            this.slack.post(job.channel, job.thread, text, undefined, {
              allowed: () => allowed(job),
            }),
          allowed: () => allowed(job),
        },
        shutdown,
      );

      if (output.length > 0) {
        await readReceipt(false);
      }

      if (this.store.finish(job.id)) {
        return true;
      }

      this.refused(job, "finish");
    } catch {
      this.log.warn({ job: job.id }, "Slack delivery failed");

      if (job.attempts >= 7) {
        if (
          allowed(job) &&
          this.store.attachmentRecords
            .attachments(job.id)
            .some((file) => file.phase !== "shared")
        ) {
          await this.slack
            .post(
              job.channel,
              job.thread,
              "Attachment delivery failed or is unconfirmed. The agent work was not rerun.",
              undefined,
              { allowed: () => allowed(job) },
            )
            .catch(() => {});
        }

        if (!this.store.finish(job.id, "failed")) {
          this.refused(job, "finish");
        }
      } else if (!this.store.retry(job.id, retryAt(job))) {
        this.refused(job, "retry");
      }
    }

    return;
  }

  public async close() {
    await this.activity.close();
  }
}
