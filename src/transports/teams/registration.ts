import { designCardFeedback } from "./design-approval-card";
import {
  type TeamsActivity,
  activitySchema,
  designCardInvokeSchema,
} from "./activity";
import { TeamsDocuments, isDocumentRef } from "./inbound-documents";
import { downloadImages, incomingImageRefs } from "./inbound-images";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import type { Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Result, Schema } from "effect";
import type { AgentBackend, PendingPermission } from "../../backends/backend";
import type { TeamsConfig } from "../../config";
import type { FleetSource } from "../../coordination/fleet/protocol";
import {
  fleetAuthority,
  fleetInstructions,
} from "../../coordination/fleet/fleet-policy";
import {
  fleetResultSource,
  fleetSourceReference,
} from "../../coordination/fleet/fleet-source";
import type { GatewayTransport, TransportDelivery } from "../../gateway/ports";
import { backendFingerprint } from "../../gateway/routing";
import type { Store } from "../../gateway/store";
import { resolveWaiting } from "../../config/waiting-overrides";
import { botDisplayName } from "../../shared/waiting";
import {
  BotFrameworkKeyStore,
  checkActivityBinding,
  verifyBotFrameworkToken,
} from "./botframework-auth";
import {
  ConnectorClient,
  ConnectorError,
  ManagedIdentityTokenProvider,
  isDefiniteRefusal,
} from "./connector";
import { RetryTeamsActivity, createTeamsListener } from "./http";
import { teamsImageTransport } from "./images";
import { TeamsDesignReviews } from "./design-reviews";
import { TeamsPresence } from "./presence";
import {
  type ActivityIdentity,
  TEAMS_MESSAGE_BYTE_BUDGET,
  allowedActivity,
  allowedHuman,
  chunkText,
  conversationAccess,
  extractText,
  hasBotMention,
  hasHumanAuthority,
  quotedReplies,
} from "./teams";
import {
  type SocketIdentity,
  listenOnUnixSocket,
  unlinkOwnSocket,
} from "../../lib/unix-socket";

export { type TeamsActivity, activitySchema } from "./activity";

export { allowedActivity } from "./teams";

function cardMessage(value: string) {
  return {
    statusCode: 200 as const,
    type: "application/vnd.microsoft.activity.message" as const,
    value,
  };
}

type TeamsConnector = Pick<ConnectorClient, "sendToConversation"> &
  Partial<Pick<ConnectorClient, "fetchImage">>;

type Reference = {
  conversation: string;
  service: string;
  recipient: string;
  user: string;
  personal: number;
  scope: string;
};

type Approval = {
  token: string;
  request: string;
  session: string;
  conversation: string;
  user: string;
  input: string;
  expires: number;
  fingerprint: string;
  used: number;
  notified: number;
};

const permissionFingerprint = (request: PendingPermission) =>
  createHash("sha256").update(JSON.stringify(request)).digest("hex");

/** Authenticated intake and durable references; no approval text reaches a model. */
export class TeamsRegistration {
  public sourceRecorder: ((source: FleetSource) => void) | undefined;
  public readonly key: string;
  public readonly transport: GatewayTransport;
  public readonly delivery: TransportDelivery;
  private readonly db: Database;
  private readonly documents: TeamsDocuments;
  private readonly connector: TeamsConnector;
  private readonly designReviews: TeamsDesignReviews | undefined;
  private readonly participant: TeamsRegistration | undefined;
  private server: Server | undefined;
  private socketIdentity: SocketIdentity | undefined;
  private readonly abort = new AbortController();
  private loop: Promise<void> | undefined;
  private designLoop: Promise<void> | undefined;
  public constructor(
    public readonly config: TeamsConfig,
    path: string,
    private readonly store: Store,
    private readonly backend: AgentBackend,
    private readonly log: (message: string) => void,
    io: {
      connector?: TeamsConnector;
      documents?: TeamsDocuments;
      participant?: TeamsRegistration;
      auditDecision?: (
        reference: string,
        outcome: "approved" | "changes requested",
      ) => void;
    } = {},
  ) {
    this.participant = io.participant;
    this.documents = io.documents ?? new TeamsDocuments(config);
    this.key = JSON.stringify([
      "teams",
      config.id,
      config.botClientId,
      config.tenantId,
      backendFingerprint(config),
    ]);
    this.db = new Database(path, { create: true });
    chmodSync(path, 0o600);

    if (config.designReviews) {
      this.designReviews = new TeamsDesignReviews(this.db, {
        ...config.designReviews,
        tenant: config.tenantId,
        auditDecision: io.auditDecision,
      });
    }

    this.db.run(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS conversations(conversation TEXT PRIMARY KEY, service TEXT NOT NULL, recipient TEXT NOT NULL, user TEXT NOT NULL, personal INTEGER NOT NULL, scope TEXT NOT NULL); CREATE TABLE IF NOT EXISTS approvals(token TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, session TEXT NOT NULL, conversation TEXT NOT NULL, user TEXT NOT NULL, input TEXT NOT NULL, expires INTEGER NOT NULL, fingerprint TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0);",
    );

    // A pre-migration offer may have been delivered. Retrying its notification
    // Is harmless: it retains the same one-use token, and used rows stay used.
    if (
      !this.db
        .query<{ name: string }, []>("PRAGMA table_info(approvals)")
        .all()
        .some((column) => column.name === "notified")
    ) {
      this.db.run(
        "ALTER TABLE approvals ADD COLUMN notified INTEGER NOT NULL DEFAULT 0",
      );
    }

    this.connector =
      io.connector ??
      new ConnectorClient({
        tokenProvider: new ManagedIdentityTokenProvider({
          clientId: config.botClientId,
        }),
      });

    const presence =
      config.livePresence !== false ? new TeamsPresence() : undefined;

    this.transport = {
      ...(presence && {
        turnStatus: (job) =>
          !job.fleet &&
          !job.sender &&
          job.eventId === `${job.channel}:${job.thread}` &&
          job.received &&
          Math.abs(Date.now() - job.received) <= 120_000
            ? ("notice" as const)
            : ("quiet" as const),
      }),
      name: "teams",
      failureText: (cause) =>
        cause === "attachments"
          ? "Stargate could not read the Teams attachments. Try attaching them again, or resend the message on its own. Confirm the file types, size limits, and the bot’s file configuration."
          : undefined,
      key: this.key,
      allowed: (user, channel) => this.allowed(user, channel),
      source: (job) => {
        if (job.fleet?.kind === "timer") {
          const original = this.store.jobByEvent(
            this.key,
            job.fleet.originEvent,
          );

          return {
            transport: "teams",
            channel: job.channel,
            thread: job.thread,
            message: job.eventId,
            user: config.id,
            authority: "agent",
            ...(original &&
              this.sourceRecorder && {
                reference: fleetSourceReference(
                  "teams",
                  this.key,
                  job.channel,
                  original.thread,
                ),
              }),
          };
        }

        const resultSource = fleetResultSource(job);

        if (resultSource) {
          return resultSource;
        }

        return {
          transport: "teams",
          channel: job.channel,
          thread: job.thread,
          message: job.eventId.slice(job.channel.length + 1),
          user: job.user,
          ...(this.sourceRecorder && {
            reference: fleetSourceReference(
              "teams",
              this.key,
              job.channel,
              job.eventId.slice(job.channel.length + 1),
            ),
          }),
          ...(config.fleetPolicy && { authority: "human" as const }),
        };
      },
      note: () => {},
      ...(config.fleetPolicy && {
        instructions: () =>
          config.fleetPolicy ? fleetInstructions(config.fleetPolicy) : "",
      }),
    };
    this.delivery = {
      ...(presence && {
        working: async (channel, thread, signal, allowed, mode, read) => {
          const ref = this.reference(channel);

          if (mode !== "notice" || !ref || !allowed) {
            return;
          }

          const active = () =>
            allowed() &&
            this.allowed(ref.user, channel) &&
            this.reference(channel)?.service === ref.service;

          // The same settings and captain override as Slack, read once
          // Per turn; an active turn keeps its initial values.
          const waiting = {
            ...(await resolveWaiting(config)),
            name: botDisplayName(config),
          };

          await presence.working(
            channel,
            thread,
            AbortSignal.any([signal, this.abort.signal]),
            active,
            read ?? (() => {}),
            async (activity, signal) => {
              if (!active()) {
                throw new Error("Teams presence no longer available");
              }

              return this.connector.sendToConversation(
                ref.service,
                channel,
                activity,
                { signal, retryServerErrors: false },
              );
            },
            waiting,
          );
        },
      }),
      files: teamsImageTransport(
        async (channel, _thread, activity, signal, allowed) => {
          const reference = this.reference(channel);

          if (
            !reference ||
            !this.allowed(reference.user, channel) ||
            (allowed && !allowed())
          ) {
            throw new Error("Teams image delivery access denied");
          }

          return this.connector.sendToConversation(
            reference.service,
            channel,
            activity,
            {
              signal: AbortSignal.any([signal, this.abort.signal]),
              retryServerErrors: false,
            },
          );
        },
        async (refs, channel, stop) => {
          const ref = this.reference(channel);

          if (!ref || !this.allowed(ref.user, channel)) {
            throw new Error("Teams attachments unavailable");
          }

          const signal = AbortSignal.any([
            stop,
            this.abort.signal,
            AbortSignal.timeout(30_000),
          ]);

          const images = refs.filter((id) => !isDocumentRef(id));
          const documents = refs.filter((id) => isDocumentRef(id));

          const files = await downloadImages(
            ref.service,
            images,
            signal,
            (url, active) => {
              if (!this.connector.fetchImage) {
                throw new Error("Teams image unavailable");
              }

              return this.connector.fetchImage(ref.service, url, active);
            },
          );

          return files.concat(
            await this.documents.download(documents, channel, files, signal),
          );
        },
      ),
      post: async (channel, thread, text, _stop, unit) => {
        if (unit?.allowed && !(await unit.allowed())) {
          return;
        }

        if (
          presence &&
          unit &&
          "part" in unit &&
          unit.part === 0 &&
          this.store.jobByEvent(this.key, `${channel}:${thread}`)?.id ===
            unit.job
        ) {
          const ref = this.reference(channel);

          if (
            ref &&
            this.allowed(ref.user, channel) &&
            (await presence.final(
              channel,
              thread,
              { type: "message", text },
              this.abort.signal,
              (activity, signal) =>
                this.connector.sendToConversation(
                  ref.service,
                  channel,
                  activity,
                  { signal, retryServerErrors: false },
                ),
            ))
          ) {
            return;
          }
        }

        await this.send(channel, text, thread);
      },
      prepareReply: (text) =>
        chunkText(text, 12_000, TEAMS_MESSAGE_BYTE_BUDGET),
    };
  }
  private reference(conversation: string) {
    return this.db
      .query<Reference, [string]>(
        "SELECT * FROM conversations WHERE conversation=?",
      )
      .get(conversation);
  }
  private allowed(user: string, conversation: string) {
    const reference = this.reference(conversation);

    return Boolean(
      reference &&
      conversationAccess(
        this.config,
        reference.scope,
        reference.personal !== 0,
      ) &&
      this.config.access.users.some(
        (id) => id.toLowerCase() === user.toLowerCase(),
      ) &&
      !this.config.access.deniedUsers.some(
        (id) => id.toLowerCase() === user.toLowerCase(),
      ),
    );
  }
  private async send(conversation: string, text: string, replyToId?: string) {
    const reference = this.reference(conversation);

    if (!reference || !this.allowed(reference.user, conversation)) {
      throw new Error("Teams conversation is unavailable");
    }

    const response = await this.connector.sendToConversation(
      reference.service,
      conversation,
      { type: "message", text, ...(replyToId && { replyToId }) },
      { signal: this.abort.signal, retryServerErrors: false },
    );

    return response.id;
  }
  /** Send a scheduled briefing to an explicitly configured, learned group. */
  public async morningSummary(
    channel: string,
    text: string,
    signal: AbortSignal,
  ) {
    const reference =
      this.reference(channel) ??
      (channel.endsWith("@thread.tacv2")
        ? this.db
            .query<Reference, [string, string]>(
              "SELECT * FROM conversations WHERE scope=? AND personal=0 AND instr(conversation,?)=1 ORDER BY rowid DESC LIMIT 1",
            )
            .get(channel, channel + ";messageid=")
        : null);

    if (!reference || signal.aborted) {
      return { state: "refused", retryable: true } as const;
    }

    if (
      reference.personal ||
      !hasHumanAuthority(this.config, reference.user) ||
      !this.allowed(reference.user, reference.conversation) ||
      this.config.access.deniedChannels.includes(channel)
    ) {
      return { state: "refused", retryable: false } as const;
    }

    try {
      const result = await this.connector.sendToConversation(
        reference.service,
        channel,
        { type: "message", text },
        {
          signal: AbortSignal.any([signal, this.abort.signal]),
          retryServerErrors: false,
        },
      );

      return result.id
        ? ({ state: "sent" } as const)
        : ({ state: "unknown" } as const);
    } catch (error) {
      return isDefiniteRefusal(error)
        ? ({
            state: "refused",
            retryable: error instanceof ConnectorError && error.status === 429,
          } as const)
        : ({ state: "unknown" } as const);
    }
  }

  private designReviewer(activity: ActivityIdentity) {
    const route = this.config.designReviews;

    const user =
      allowedHuman(this.config, activity) ??
      (this.participant && allowedHuman(this.participant.config, activity));

    if (
      !this.designReviews ||
      !route ||
      !user ||
      activity.conversation.conversationType !== "groupChat" ||
      activity.conversation.id !== route.conversation ||
      !this.designReviews.group() ||
      !this.allowedDesignReviewer(user, route.conversation)
    ) {
      return;
    }

    return { reviews: this.designReviews, route, user };
  }

  private allowedDesignReviewer(user: string, chat: string) {
    const participant = this.participant?.config;

    if (
      participant?.access.channels.includes(chat) &&
      !participant.access.deniedChannels.includes(chat) &&
      participant.access.users.some((id) => id.toLowerCase() === user) &&
      !participant.access.deniedUsers.some((id) => id.toLowerCase() === user)
    ) {
      return true;
    }

    return hasHumanAuthority(this.config, user) && this.allowed(user, chat);
  }

  private async designCard(raw: Record<string, unknown>) {
    const parsed = Schema.decodeUnknownResult(designCardInvokeSchema)(raw);

    if (Result.isFailure(parsed)) {
      return cardMessage("This approval control is unavailable.");
    }

    const reviewer = this.designReviewer(parsed.success);

    if (!reviewer?.route.approvalCards) {
      return cardMessage("You cannot use this approval control.");
    }

    const outcome = await reviewer.reviews.answerCard(
      parsed.success,
      reviewer.user,
      this.abort.signal,
    );

    return cardMessage(
      outcome
        ? designCardFeedback[outcome]
        : "This approval control is unavailable.",
    );
  }

  private async designAnswer(activity: TeamsActivity) {
    const reviewer = this.designReviewer(activity);

    if (!reviewer) {
      return false;
    }

    const { reviews, route, user } = reviewer;

    const outcome = await reviews.answer(activity, user, this.abort.signal);

    if (!outcome) {
      return false;
    }

    if (outcome === "retry") {
      throw new RetryTeamsActivity("Teams design opening receipt is pending");
    }

    if (outcome !== "duplicate") {
      const replies = {
        recorded: "Your decision is recorded in Subspace.",
        stale:
          "I couldn't match this reply to a current review. Open the decision in Subspace and check the current revision.",
        waiting:
          "Teams has not confirmed this request yet. Try again once it arrives, or open the decision in Subspace.",
        failed:
          "I couldn't confirm this reply was recorded. Check the decision in Subspace.",
      };

      await this.send(route.conversation, replies[outcome], activity.id).catch(
        () => {
          this.log("Teams design reply acknowledgement unavailable");
        },
      );
    }

    return true;
  }

  public async accept(raw: unknown): Promise<boolean> {
    const parsed = Schema.decodeUnknownResult(activitySchema)(raw);

    if (Result.isFailure(parsed)) {
      return false;
    }

    const activity = parsed.success;

    if (await this.designAnswer(activity)) {
      return true;
    }

    if (!allowedActivity(this.config, activity)) {
      return this.participant &&
        activity.conversation.conversationType !== "personal" &&
        (hasBotMention(activity) || activity.replyToId !== undefined)
        ? this.participant.accept({ ...activity, attachments: [] })
        : false;
    }

    const user = activity.from.aadObjectId?.toLowerCase() ?? "";
    const conversation = activity.conversation.id;

    const personal = activity.conversation.conversationType === "personal";

    const displayName = activity.from.name
      ?.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
      .trim();

    const senderName =
      displayName && Array.from(displayName).slice(0, 200).join("");

    const quote = quotedReplies(activity.text, activity.entities);
    const body = extractText({ ...activity, text: quote.body });

    const images =
      this.config.incomingImages === false
        ? { refs: [], unavailable: false }
        : incomingImageRefs(activity.serviceUrl, activity.attachments);

    const prepared = this.documents.prepare(
      activity,
      !body && images.unavailable && images.refs.length === 0
        ? ["teams:image-unavailable"]
        : images.refs,
    );

    const { files } = prepared;

    if (!body && files.length === 0) {
      return false;
    }

    const eventId = `${conversation}:${activity.id}`;

    if (this.store.jobByEvent(this.key, eventId)) {
      return true;
    }

    this.db
      .query(
        "INSERT INTO conversations VALUES(?,?,?,?,?,?) ON CONFLICT(conversation) DO UPDATE SET service=excluded.service,recipient=excluded.recipient,user=excluded.user,personal=excluded.personal,scope=excluded.scope",
      )
      .run(
        conversation,
        activity.serviceUrl,
        activity.recipient.id,
        user,
        Number(personal),
        activity.channelData?.channel?.id ?? conversation,
      );

    this.designReviews?.rememberGroup(activity, user);

    if (/^\/?(?:approve|deny)\b/i.test(body)) {
      await this.approve(activity, body);

      return true;
    }

    if (this.sourceRecorder && this.config.fleetPolicy) {
      this.sourceRecorder({
        reference: fleetSourceReference(
          "teams",
          this.key,
          conversation,
          activity.id,
        ),
        transport: "teams",
        account: user,
        ...(senderName && { displayName: senderName }),
        authority: fleetAuthority(this.config.fleetPolicy, user),
        text: activity.text,
        channel: conversation,
        messageID: activity.id,
        receivedAt: activity.timestamp ?? new Date().toISOString(),
        origin: { botKey: this.key, eventId },
      });
    }

    const request =
      body ||
      (prepared.hasDocuments
        ? "Inspect the attached file."
        : "Inspect the attached screenshot.");

    const incoming = {
      eventId,
      botKey: this.key,
      conversation: JSON.stringify([this.key, conversation]),
      channel: conversation,
      thread: activity.id,
      ...(this.config.livePresence !== false && {
        received: activity.timestamp
          ? Date.parse(activity.timestamp)
          : Date.now(),
      }),
      user,
      text: [
        senderName &&
          `Teams sender display name (metadata): ${JSON.stringify(senderName)}`,
        request,
        quote.context,
        images.unavailable &&
          "Teams attachment status: an image could not be retrieved. Teams can send emoji this way. If the request refers to a missing image, say it was unavailable.",
      ]
        .filter(Boolean)
        .join("\n\n"),
      files,
    };

    const scope = JSON.stringify([
      conversation,
      activity.conversation.conversationType === "channel"
        ? (activity.replyToId ?? activity.id)
        : null,
    ]);

    const queued = this.config.followUpTimers
      ? this.store.teamsTimers.admitHuman(incoming, scope)
      : this.store.enqueue(incoming);

    if (queued) {
      prepared.remember?.();
    }

    return true;
  }
  private async approve(activity: TeamsActivity, text: string) {
    const match = /^\/?(approve|deny) ([a-f0-9]{32})$/i.exec(text);
    const user = activity.from.aadObjectId?.toLowerCase() ?? "";

    if (
      !match ||
      activity.conversation.conversationType !== "personal" ||
      !this.config.approvalUsers.some((id) => id.toLowerCase() === user)
    ) {
      return;
    }

    const token = match[2];

    if (!token) {
      return;
    }

    const row = this.db
      .query<Approval, [string]>("SELECT * FROM approvals WHERE token=?")
      .get(token);

    if (
      !row ||
      row.used ||
      row.user !== user ||
      row.conversation !== activity.conversation.id ||
      row.expires <= Date.now() ||
      row.session !== this.backend.sessionID
    ) {
      return;
    }

    if (!this.backend.replyPermission || !(await this.currentApproval(row))) {
      return;
    }

    // Consume before the API call: an uncertain outcome can never replay approval.
    if (
      !this.db
        .query(
          "UPDATE approvals SET used=1 WHERE token=? AND used=0 AND expires>?",
        )
        .run(token, Date.now()).changes
    ) {
      return;
    }

    await this.backend.replyPermission(
      row.session,
      row.request,
      match[1]?.toLowerCase() === "approve" ? "once" : "reject",
      this.abort.signal,
    );
    await this.send(row.conversation, "Permission decision recorded.");
  }

  /** A notification and a decision require the same current native evidence. */
  private async currentApproval(
    row: Approval,
  ): Promise<PendingPermission | undefined> {
    const reference = this.reference(row.conversation);

    if (
      row.used ||
      row.expires <= Date.now() ||
      row.session !== this.backend.sessionID ||
      !reference?.personal ||
      reference.user !== row.user ||
      !this.config.approvalUsers.some((id) => id.toLowerCase() === row.user) ||
      !this.allowed(row.user, row.conversation)
    ) {
      return;
    }

    const pending = await this.backend.pendingPermissions?.(
      row.session,
      this.abort.signal,
    );

    const request = pending?.find(
      (request) =>
        request.id === row.request && request.sessionID === row.session,
    );

    if (!request || permissionFingerprint(request) !== row.fingerprint) {
      return;
    }

    if (
      !(await this.backend.permissionBelongsToInput?.(
        row.session,
        row.request,
        row.input,
        this.abort.signal,
      ))
    ) {
      return;
    }

    this.abort.signal.throwIfAborted();
    const owner = this.store.jobByInput(this.key, row.input);
    const currentReference = this.reference(row.conversation);

    if (
      owner?.status !== "running" ||
      owner.fleet !== undefined ||
      owner.user !== row.user ||
      owner.channel !== row.conversation ||
      !currentReference?.personal ||
      currentReference.user !== row.user ||
      row.session !== this.backend.sessionID ||
      row.expires <= Date.now() ||
      !this.config.approvalUsers.some((id) => id.toLowerCase() === row.user) ||
      !this.allowed(row.user, row.conversation)
    ) {
      return;
    }

    return request;
  }
  public async pollApprovals() {
    const session = this.backend.sessionID;

    if (
      !session ||
      !this.backend.pendingPermissions ||
      !this.backend.permissionBelongsToInput
    ) {
      return;
    }

    for (const request of await this.backend.pendingPermissions(
      session,
      this.abort.signal,
    )) {
      if (request.sessionID !== session) {
        continue;
      }

      let owner:
        | { user: string; conversation: string; input: string }
        | undefined;

      for (const candidate of this.store.permissionCandidates(this.key)) {
        if (
          candidate.input &&
          !candidate.fleet &&
          this.config.approvalUsers.some(
            (id) => id.toLowerCase() === candidate.user,
          ) &&
          this.reference(candidate.channel)?.personal &&
          (await this.backend.permissionBelongsToInput(
            session,
            request.id,
            candidate.input,
            this.abort.signal,
          ))
        ) {
          owner = {
            user: candidate.user,
            conversation: candidate.channel,
            input: candidate.input,
          };
          break;
        }
      }

      if (!owner) {
        continue;
      }

      const offerOwner = owner;

      const row = this.db
        .transaction((): Approval | undefined => {
          const existing = this.db
            .query<Approval, [string]>(
              "SELECT * FROM approvals WHERE request=?",
            )
            .get(request.id);

          const fingerprint = permissionFingerprint(request);

          if (existing) {
            // A consumed token is a permanent tombstone, including uncertain API
            // Outcomes. A changed owner or request may never borrow an old offer.
            if (
              existing.used ||
              existing.session !== session ||
              existing.user !== offerOwner.user ||
              existing.conversation !== offerOwner.conversation ||
              existing.input !== offerOwner.input ||
              existing.fingerprint !== fingerprint
            ) {
              return;
            }

            if (existing.expires > Date.now()) {
              return existing;
            }

            const token = randomBytes(16).toString("hex");
            const expires = Date.now() + this.config.approvalTTLms;
            this.db
              .query(
                "UPDATE approvals SET token=?,expires=?,notified=0 WHERE token=? AND used=0",
              )
              .run(token, expires, existing.token);

            return { ...existing, token, expires, notified: 0 };
          }

          const fresh: Approval = {
            token: randomBytes(16).toString("hex"),
            request: request.id,
            session,
            conversation: offerOwner.conversation,
            user: offerOwner.user,
            input: offerOwner.input,
            expires: Date.now() + this.config.approvalTTLms,
            fingerprint,
            used: 0,
            notified: 0,
          };

          this.db
            .query(
              "INSERT INTO approvals(token,request,session,conversation,user,input,expires,fingerprint,used,notified) VALUES(?,?,?,?,?,?,?,?,?,?)",
            )
            .run(
              fresh.token,
              fresh.request,
              fresh.session,
              fresh.conversation,
              fresh.user,
              fresh.input,
              fresh.expires,
              fresh.fingerprint,
              fresh.used,
              fresh.notified,
            );

          return fresh;
        })
        .immediate();

      if (!row || row.notified) {
        continue;
      }

      const current = await this.currentApproval(row);

      const live = this.db
        .query<Approval, [string]>("SELECT * FROM approvals WHERE token=?")
        .get(row.token);

      if (
        !current ||
        !live ||
        live.used ||
        live.notified ||
        live.expires <= Date.now()
      ) {
        continue;
      }

      // Tool arguments and provider errors may contain secrets; publish only action.
      await this.send(
        row.conversation,
        `OpenCode requests ${current.action.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 80)}. Reply approve ${row.token} or deny ${row.token}. Valid once for ${Math.max(1, Math.ceil((row.expires - Date.now()) / 1000))} seconds.`,
      );
      this.db
        .query("UPDATE approvals SET notified=1 WHERE token=? AND used=0")
        .run(row.token);
    }
  }
  private startDesignReviews(open: () => boolean) {
    const chat = this.config.designReviews?.conversation;
    const reviews = this.designReviews;

    if (!chat || !reviews) {
      return;
    }

    const allowed = (user: string) => this.allowed(user, chat);
    this.designLoop = reviews.run(
      () => {
        const group = reviews.group();

        return open() && group !== null && allowed(group.user);
      },
      (user) => this.allowedDesignReviewer(user, chat),
      async (activity, replaceActivityId) => {
        const group = reviews.group();

        if (!group || !allowed(group.user) || !open()) {
          return null;
        }

        const result = await this.connector.sendToConversation(
          group.service,
          chat,
          activity,
          {
            signal: this.abort.signal,
            retryServerErrors: false,
            ...(replaceActivityId && { replaceActivityId }),
          },
        );

        return result.id;
      },
      this.abort.signal,
      this.log,
    );
  }

  public async acceptAuthenticatedActivity(activity: Record<string, unknown>) {
    if (
      activity["type"] === "invoke" &&
      activity["name"] === "adaptiveCard/action"
    ) {
      return this.designCard(activity);
    }

    await this.accept(activity);

    return;
  }

  public async start(open: () => boolean) {
    const keyStore = new BotFrameworkKeyStore();
    this.server = createTeamsListener({
      verifyToken: (authorization) =>
        verifyBotFrameworkToken(authorization, {
          keyStore,
          appId: this.config.botClientId,
        }),
      checkActivity: (token, activity) => {
        checkActivityBinding(token, {
          serviceUrl: activity["serviceUrl"],
          channelId: activity["channelId"],
        });
      },
      onActivity: async (activity) => {
        if (!open()) {
          throw new Error("Teams intake stopped");
        }

        return this.acceptAuthenticatedActivity(activity);
      },
      log: this.log,
    });
    this.socketIdentity = await listenOnUnixSocket(
      this.server,
      this.config.socketPath,
      { signal: this.abort.signal },
    );
    this.startDesignReviews(open);
    this.loop = (async () => {
      while (!this.abort.signal.aborted) {
        const pin = this.backend.sessionID;

        if (open() && this.config.followUpTimers && pin) {
          try {
            this.store.teamsTimers.releaseDue(this.key, pin);
          } catch {
            this.log("Teams follow-up timer check unavailable");
          }
        }

        await this.pollApprovals().catch(() => {
          this.log("Teams permission check unavailable");
        });

        await delay(1000, undefined, { signal: this.abort.signal }).catch(
          () => {},
        );
      }
    })();
  }
  public async close() {
    this.abort.abort();
    const server = this.server;

    if (server?.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }

    unlinkOwnSocket(this.config.socketPath, this.socketIdentity);
    await Promise.all([this.loop, this.designLoop]);
    this.db.close();
  }
}
