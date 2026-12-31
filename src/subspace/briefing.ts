import { createHash, randomUUID } from "node:crypto";
import { Option, Schema } from "effect";
import { ResponseTooLarge, readAll, socketRequest } from "./bridge";
import {
  type SubspaceOfficer,
  readPrivateFile,
  writePrivateFile,
} from "./files";

const id = Schema.String.check(Schema.isUUID());

const identity = Schema.is(
  Schema.Struct({
    kind: Schema.Literal("agent"),
    userId: id,
    agentName: Schema.String,
    agentRank: Schema.Literals(["captain", "rearAdmiral"]),
    fleetId: id,
    fleet: Schema.NullOr(Schema.String),
    shipId: Schema.NullOr(id),
    ship: Schema.NullOr(Schema.String),
  }),
);

const fence = {
  baseRevision: Schema.NullOr(Schema.Int),
  audienceVersion: Schema.String.check(Schema.isMinCodePoints(1)),
  workVersion: Schema.String.check(Schema.isMinCodePoints(1)),
};

const hasFence = Schema.is(Schema.Struct(fence));

// The API also serves history. Keep older messages out of normal work turns.
const read = Schema.decodeUnknownOption(
  Schema.Struct({
    ...fence,
    confirmed: Schema.Boolean,
    current: Schema.optional(Schema.Unknown),
    freshness: Schema.optional(Schema.String),
    issueReferences: Schema.Array(Schema.String),
    actions: Schema.Array(Schema.Unknown),
  }),
);

const generatedBriefing = Schema.is(
  Schema.Struct({ generated: Schema.Literal(true) }),
);

function initialBriefingPlacement(current: unknown, assignment: string) {
  if (current === null || generatedBriefing(current)) {
    return createHash("sha256").update(assignment).digest("hex");
  }

  return;
}

const receipt = Schema.decodeUnknownOption(
  Schema.Struct({
    baseRevision: Schema.optional(fence.baseRevision),
    audienceVersion: Schema.optional(fence.audienceVersion),
    workVersion: Schema.optional(fence.workVersion),
    changed: Schema.Boolean,
    revision: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
    nextDueAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  }),
);

const hasActionId = Schema.is(Schema.Struct({ id: Schema.String }));

const threadRoot = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u),
);

const action = Schema.Struct({
  id,
  kind: Schema.Literals(["question", "approval", "merge", "review"]),
  title: Schema.String,
  reference: Schema.String,
  threadRootId: Schema.optional(Schema.NullOr(threadRoot)),
  assigneeId: id,
  reviewerLogin: Schema.optional(Schema.String),
  urgent: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter(
    (item) =>
      !item.threadRootId ||
      (item.reference === "channel" &&
        (item.kind === "question" || item.kind === "approval")),
  ),
);

const draft = Schema.Struct({
  ...fence,
  confirmed: Schema.Boolean,
  headline: Schema.String,
  body: Schema.String,
  nextStep: Schema.String,
  issueReferences: Schema.Array(Schema.String),
  actions: Schema.optional(Schema.Array(action)),
  resolve: Schema.optional(Schema.Array(id)),
});

const submission = Schema.decodeUnknownOption(
  Schema.Struct({
    ...draft.fields,
    replaces: Schema.optional(id),
    discard: Schema.optional(Schema.Array(id)),
  }),
  { onExcessProperty: "error" },
);

function sameRequest(prior: typeof action.Type, current: typeof action.Type) {
  return (
    prior.id.toLowerCase() === current.id.toLowerCase() &&
    prior.kind === current.kind &&
    prior.reference === current.reference &&
    prior.assigneeId.toLowerCase() === current.assigneeId.toLowerCase() &&
    prior.reviewerLogin === current.reviewerLogin
  );
}

const registeredRequest = Schema.is(
  Schema.Struct({
    id,
    shipId: Schema.NullOr(id),
    threadRootId: Schema.optional(Schema.NullOr(threadRoot)),
  }),
);

const turn = Schema.Struct({
  ...fence,
  beginTurn: Schema.Literal(true),
  operationId: id,
});

const pendingTurn = Schema.Struct({
  ...turn.fields,
  initialReceipt: Schema.optional(Schema.Literals(["awaiting", "malformed"])),
});

const exhaustedInitialReceipt = "initial-receipt-exhausted";

const stateSchema = Schema.Struct({
  assignment: Schema.optional(Schema.String),
  last: Schema.optional(Schema.Struct(fence)),
  escalation: Schema.optional(id),
  resumed: Schema.optional(id),
  audienceVersion: Schema.optional(Schema.String),
  invalidate: Schema.Union([
    Schema.Boolean,
    Schema.Literal(exhaustedInitialReceipt),
    pendingTurn,
  ]),
  pending: Schema.optional(
    Schema.Struct({ token: id, briefing: draft, held: Schema.Boolean }),
  ),
});

type State = typeof stateSchema.Type;

type RenewalOwner = {
  expectedOfficerId: string;
  expectedFleetId: string;
  expectedShipId: string | null;
};

const valid = Schema.is(stateSchema);
const quietRenewalsBetweenChecks = 4;

export class BriefingError extends Error {
  public constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

class InvalidBriefingReceipt extends BriefingError {
  public constructor() {
    super("Briefing receipt missing or invalid.");
  }
}

/** The local operation never accepts a path, identity, deadline or refresh override. */
async function exchange(
  socket: string,
  timeoutMs: number | undefined,
  path: string,
  input?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout((timeoutMs ?? 5000) + 1000);

  const unavailable = (error: unknown): never => {
    signal?.throwIfAborted();

    if (error instanceof ResponseTooLarge) {
      throw error;
    }

    if (deadline.aborted) {
      throw new BriefingError("Briefing request timed out.", 408);
    }

    throw new BriefingError("Briefing transport unavailable.", 503);
  };

  const reply = await socketRequest(
    socket,
    input ? "POST" : "GET",
    path,
    {
      accept: "application/json",
      ...(input && { "content-type": "application/json" }),
    },
    input ? Buffer.from(input) : undefined,
    signal ? AbortSignal.any([signal, deadline]) : deadline,
  ).catch(unavailable);

  if (reply.status !== 200) {
    reply.body.destroy();
    throw new BriefingError(
      reply.status === 409
        ? "Briefing changed. Read the current briefing and reconcile pending work."
        : `Briefing unavailable (HTTP ${reply.status}). Check delivery before yielding.`,
      reply.status,
    );
  }

  const bytes = await readAll(reply.body, 1024 * 1024).catch(unavailable);

  return JSON.parse(bytes.toString("utf8")) as unknown;
}

// The combined signal retains the first reason even if shutdown follows
// A caller disconnect before the draft reaches disk.
export function callerDisconnected(
  signal?: AbortSignal,
  shutdown?: AbortSignal,
) {
  return (
    signal?.aborted === true &&
    (!shutdown?.aborted || signal.reason !== shutdown.reason)
  );
}

/** One durable, private slot per signing socket. Conflicts never rebase themselves. */
export class BriefingOutbox {
  private tail = Promise.resolve();
  private active = 0;
  private overlap = false;

  // Separate registrations can share this officer's signing socket. Once
  // Turns overlap, neither can vouch for the other. Only a later independent
  // Turn can confirm again. Requests remain writable throughout.
  private generation = 0;
  private track(signal: AbortSignal, urgent = false) {
    signal.throwIfAborted();
    const standalone = !urgent && this.active === 0;
    const generation = ++this.generation;

    if (!standalone) {
      this.overlap = true;
    }

    this.active++;
    signal.addEventListener(
      "abort",
      () => {
        this.active--;
      },
      { once: true },
    );

    return () => {
      if (standalone && generation === this.generation && !signal.aborted) {
        this.overlap = false;
      }
    };
  }

  private loaded = false;
  private unsavedEscalation: string | undefined;
  private state: State = { invalidate: false };
  private quietRenewal:
    | { root: string; owner: RenewalOwner; remaining: number }
    | undefined;
  public constructor(
    private readonly options: {
      officer: SubspaceOfficer;
      socket: string;
      path: string;
      origin: string;
      timeoutMs?: number;
      intervalMinutes: number;
      fleet?: string | undefined;
    },
  ) {}

  private run<T>(operation: () => Promise<T>) {
    const task = this.tail.then(async () => {
      if (!this.loaded) {
        const saved = await readPrivateFile(
          this.options.path,
          256 * 1024,
          "Officer briefing",
        );

        if (saved) {
          const value: unknown = JSON.parse(saved);

          if (!valid(value)) {
            throw new Error("Unreadable briefing outbox");
          }

          this.state = value;

          if (value.escalation && value.escalation !== value.resumed) {
            this.overlap = true;
          }
        }

        this.loaded = true;
      }

      try {
        await this.adoptEscalation();

        return await operation();
      } finally {
        // Every outbox operation shares this boundary, including an aborted
        // Renewal or a retry interrupted before it reaches the POST guard.
        const pending = this.state.pending;

        if (this.overlap && pending?.briefing.confirmed && !pending.held) {
          await this.hold(pending);
        }
      }
    });

    this.tail = task.then(
      () => {},
      () => {
        this.quietRenewal = undefined;
      },
    );

    return task;
  }

  private async save(next: State) {
    await writePrivateFile(this.options.path, JSON.stringify(next));
    this.state = next;
  }

  private async target(signal?: AbortSignal) {
    this.quietRenewal = undefined;

    try {
      return await this.lookup(signal);
    } catch (error) {
      // A rejected draft may contain valid requests. Only failed authority checks revoke the outbox.
      if (
        error instanceof BriefingError &&
        (error.status === 401 || error.status === 403 || error.status === 404)
      ) {
        await this.save({
          escalation: this.state.escalation,
          resumed: this.state.resumed,
          assignment: this.state.assignment,
          invalidate:
            this.state.invalidate === exhaustedInitialReceipt
              ? exhaustedInitialReceipt
              : this.state.invalidate !== false,
        });
      }

      throw error;
    }
  }

  private async lookup(signal?: AbortSignal) {
    const { officer, socket, origin } = this.options;

    const actor = await exchange(
      socket,
      this.options.timeoutMs,
      "/api/v1/me",
      undefined,
      signal,
    );

    if (
      !identity(actor) ||
      actor.agentName !== officer.name ||
      (this.options.fleet !== undefined &&
        actor.fleet !== this.options.fleet &&
        actor.fleetId !== this.options.fleet) ||
      actor.ship !== (officer.ship ?? null) ||
      actor.agentRank !== officer.rank ||
      (officer.rank === "captain") !== Boolean(actor.shipId)
    ) {
      throw new BriefingError("Unexpected officer identity.", 403);
    }

    const assignment = JSON.stringify([
      origin,
      actor.userId,
      actor.fleetId,
      actor.shipId,
    ]);

    if (this.state.assignment && this.state.assignment !== assignment) {
      throw new BriefingError(
        "Assignment changed. An operator must rebind the officer.",
        403,
      );
    }

    const root = `/api/v1/fleets/${actor.fleetId}/channel-status`;

    const current = Option.getOrUndefined(
      read(
        await exchange(
          socket,
          this.options.timeoutMs,
          actor.shipId ? `${root}?shipId=${actor.shipId}` : root,
          undefined,
          signal,
        ),
      ),
    );

    if (!current) {
      throw new BriefingError(
        "This API does not support maintained briefings.",
      );
    }

    const { baseRevision, workVersion, audienceVersion } = current;

    if (
      this.state.audienceVersion &&
      this.state.audienceVersion !== audienceVersion &&
      (this.state.pending || typeof this.state.invalidate === "object")
    ) {
      throw new BriefingError(
        "Assignment or audience changed. Read the new briefing.",
        403,
      );
    }

    if (
      !this.state.assignment ||
      this.state.audienceVersion !== audienceVersion ||
      this.state.last?.baseRevision !== baseRevision ||
      this.state.last.workVersion !== workVersion
    ) {
      await this.save({
        ...this.state,
        assignment,
        audienceVersion,
        last: { baseRevision, workVersion, audienceVersion },
      });
    }

    return {
      root,
      current,
      initialBriefing: initialBriefingPlacement(current.current, assignment),
      owner: {
        expectedOfficerId: actor.userId,
        expectedFleetId: actor.fleetId,
        expectedShipId: actor.shipId,
      },
    };
  }

  private async post(
    root: string,
    update: typeof turn.Type | { briefing: typeof draft.Type } | RenewalOwner,
    signal?: AbortSignal,
    allowed?: () => boolean,
  ) {
    signal?.throwIfAborted();

    if (allowed && !allowed()) {
      throw new BriefingError("Briefing delivery paused.");
    }

    if ("briefing" in update && update.briefing.confirmed && this.overlap) {
      throw new BriefingError("Work overlapped. Reconcile this draft.", 409);
    }

    const { officer, intervalMinutes, socket } = this.options;

    const result = await exchange(
      socket,
      this.options.timeoutMs,
      `${root}/reconcile`,
      JSON.stringify({
        ...(officer.rank === "rearAdmiral" && { intervalMinutes }),
        ...update,
      }),
      signal,
    ).catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        throw new InvalidBriefingReceipt();
      }

      throw error;
    });

    const ack = Option.getOrUndefined(receipt(result));

    if (!ack) {
      throw new InvalidBriefingReceipt();
    }

    if (hasFence(ack)) {
      const { baseRevision, audienceVersion, workVersion } = ack;
      await this.save({
        ...this.state,
        last: { baseRevision, audienceVersion, workVersion },
        audienceVersion,
      });
    } else if (!("expectedOfficerId" in update)) {
      throw new InvalidBriefingReceipt();
    }

    return {
      ...ack,
      nextDueAt:
        ack.nextDueAt === null
          ? null
          : new Date(ack.nextDueAt.epochMilliseconds).toISOString(),
    };
  }

  private async invalidate(
    freshId?: string,
    signal?: AbortSignal,
    allowed?: () => boolean,
    verifiedTarget?: Awaited<ReturnType<BriefingOutbox["target"]>>,
  ): Promise<void> {
    const generation = this.generation;
    const { root, current } = verifiedTarget ?? (await this.target(signal));
    signal?.throwIfAborted();
    let intent = this.state.invalidate;

    if (freshId) {
      intent = {
        beginTurn: true,
        operationId: freshId,
        baseRevision: current.baseRevision,
        workVersion: current.workVersion,
        audienceVersion: current.audienceVersion,
        ...(verifiedTarget && { initialReceipt: "awaiting" as const }),
      };
    }

    if (
      typeof intent !== "object" ||
      current.audienceVersion !== intent.audienceVersion
    ) {
      throw new BriefingError(
        "Pending turn requires a fresh signed read.",
        409,
      );
    }

    if (freshId) {
      // A failed preflight started no work. Keep any earlier unresolved intent intact.
      const pending = this.state.pending;
      await this.save({
        ...this.state,
        invalidate: intent,
        ...(pending && { pending: { ...pending, held: true } }),
      });
    }

    // Only the server can recognise an acknowledgement lost after commit.
    // Always use the original operation ID and conditions, even when the version advanced.
    const { initialReceipt, ...operation } = intent;

    try {
      await this.post(root, operation, signal, allowed);
    } catch (error) {
      if (
        error instanceof InvalidBriefingReceipt &&
        (initialReceipt || verifiedTarget)
      ) {
        if (initialReceipt !== "malformed") {
          // A transient failure during replay must leave the malformed receipt recorded.
          await this.save({
            ...this.state,
            invalidate: { ...operation, initialReceipt: "malformed" },
          });

          if (verifiedTarget && this.generation !== generation) {
            return;
          }

          return this.invalidate(undefined, signal, allowed, verifiedTarget);
        }

        // Keep renewal fenced when the API cannot supply a compatible receipt.
        await this.save({ ...this.state, invalidate: exhaustedInitialReceipt });
        throw error;
      }

      // An escalation may have raced the acknowledgement. Keep its exact
      // Intent retryable while the signed lookup still matches the receipt.
      // Never rebase a conflicting operation onto different work.
      const unchangedUrgent =
        intent.operationId === this.state.escalation &&
        current.baseRevision === intent.baseRevision &&
        current.workVersion === intent.workVersion;

      if (
        error instanceof BriefingError &&
        error.status === 409 &&
        !unchangedUrgent
      ) {
        await this.save({ ...this.state, invalidate: true });
      }

      throw error;
    }

    await this.save({ ...this.state, invalidate: false });
  }

  private async hold(pending: NonNullable<State["pending"]>) {
    if (this.state.pending === pending && !pending.held) {
      await this.save({ ...this.state, pending: { ...pending, held: true } });
    }
  }

  private async deliver(
    retry: boolean,
    signal?: AbortSignal,
    allowed?: () => boolean,
    shutdown?: AbortSignal,
  ) {
    const pending = this.state.pending;

    if (!pending) {
      return;
    }

    if (pending.held) {
      // Check for revocation, but never replay rejected work or renew over it.
      await this.target(signal);
      throw new BriefingError("Pending draft requires reconciliation.");
    }

    if (this.state.invalidate !== false) {
      throw new BriefingError("Read again to reconcile the pending turn.");
    }

    try {
      const { root, current } = await this.target(signal);

      if (current.audienceVersion !== pending.briefing.audienceVersion) {
        throw new BriefingError("The briefing audience changed.", 403);
      }

      // Only a lost acknowledgement may need a replay with the exact original base.
      const advanced = current.baseRevision !== pending.briefing.baseRevision;

      if (
        advanced ? !retry : current.workVersion !== pending.briefing.workVersion
      ) {
        throw new BriefingError(
          "Stale base. Reconcile the pending draft.",
          409,
        );
      }

      // Caller cancellation fences new writes. After submission the API may
      // Already have committed, so keep its bounded receipt and any urgent
      // Invalidation independent of the client connection.
      signal?.throwIfAborted();
      const deliverySignal = retry ? signal : undefined;

      const result = await this.post(
        root,
        {
          briefing: pending.briefing,
        },
        deliverySignal,
        allowed,
      );

      const { pending: _, ...rest } = this.state;
      await this.save(rest);

      // A dispatch may have bypassed the queue while the POST was in
      // Flight. Invalidate against its receipt before returning success.
      if (pending.briefing.confirmed && this.overlap) {
        await this.adoptEscalation();

        if (this.state.invalidate) {
          await this.invalidate(undefined, deliverySignal, allowed);
        }
      }

      return result;
    } catch (error) {
      const code = error instanceof BriefingError ? error.status : undefined;

      const rejected =
        code !== undefined &&
        code >= 400 &&
        code < 500 &&
        code !== 408 &&
        code !== 429;

      if (rejected || (!retry && callerDisconnected(signal, shutdown))) {
        await this.hold(pending);
      }

      throw error;
    }
  }

  public begin(signal: AbortSignal, initialBriefing?: string) {
    const admittedOrdinaryTurn = initialBriefing
      ? undefined
      : this.track(signal);

    return this.run(async () => {
      signal.throwIfAborted();

      if (initialBriefing && this.active > 0) {
        return "deferred";
      }

      const target = initialBriefing ? await this.target(signal) : undefined;

      if (target && target.initialBriefing !== initialBriefing) {
        return "unneeded";
      }

      // An ordinary turn records its intake before joining the outbox queue.
      if (initialBriefing && this.active > 0) {
        return "deferred";
      }

      if (
        initialBriefing &&
        this.state.invalidate === exhaustedInitialReceipt
      ) {
        throw new InvalidBriefingReceipt();
      }

      const generation = this.generation;

      const resume =
        initialBriefing !== undefined &&
        typeof this.state.invalidate === "object";

      await this.invalidate(
        resume ? undefined : randomUUID(),
        signal,
        undefined,
        target,
      );

      if (initialBriefing && this.generation !== generation) {
        return "deferred";
      }

      const admit = admittedOrdinaryTurn ?? this.track(signal);
      admit();

      return "ready";
    });
  }

  // Authenticated dispatch work must not queue behind a stalled signing exchange.
  // One opaque marker is sufficient. A later escalation also suspends assurance.
  public async escalate(signal: AbortSignal) {
    this.track(signal, true);
    this.unsavedEscalation = randomUUID();
    await this.persistEscalation();
    void this.retry().catch(() => {
      // The durable marker also runs before the next renewal.
    });
    signal.throwIfAborted();
  }

  // Latch the obligation before attempting I/O. Failed storage must stop
  // Lease renewal even when the authenticated escalation proceeds.
  private async persistEscalation() {
    const marker = this.unsavedEscalation;

    if (marker) {
      await writePrivateFile(this.options.path + ".urgent", marker);

      if (this.unsavedEscalation === marker) {
        this.unsavedEscalation = undefined;
      }
    }
  }

  private async adoptEscalation() {
    await this.persistEscalation();

    const operationId = await readPrivateFile(
      this.options.path + ".urgent",
      64,
      "Officer escalation",
    );

    if (operationId === undefined || this.state.escalation === operationId) {
      return;
    }

    if (!Schema.is(id)(operationId)) {
      throw new BriefingError("Unreadable escalation marker.");
    }

    this.overlap = true;
    const pending = this.state.pending;
    await this.save({
      ...this.state,
      escalation: operationId,
      invalidate: this.state.last
        ? { ...this.state.last, operationId, beginTurn: true }
        : true,
      ...(pending && { pending: { ...pending, held: true } }),
    });
  }

  private async flush(signal?: AbortSignal, allowed?: () => boolean) {
    if (this.state.invalidate !== false) {
      await this.invalidate(undefined, signal, allowed);
    }

    if (this.state.pending) {
      await this.deliver(true, signal, allowed);
    }
  }

  public retry() {
    return this.run(async () => {
      await this.flush();
      await this.target();
    });
  }

  public renew(signal: AbortSignal, allowed: () => boolean) {
    return this.run(async () => {
      const quiet =
        this.state.pending || this.state.invalidate !== false
          ? undefined
          : this.quietRenewal;

      this.quietRenewal = undefined;
      signal.throwIfAborted();

      if (!allowed()) {
        return;
      }

      await this.flush(signal, allowed);
      const target = quiet ?? (await this.target(signal));
      const { root, owner } = target;
      await this.adoptEscalation();
      signal.throwIfAborted();

      if (
        !allowed() ||
        this.unsavedEscalation ||
        this.state.invalidate !== false
      ) {
        return;
      }

      // Reconcile checks ownership under its write lock. A refused renewal
      // Still needs the signed lookup so it can revoke the local outbox.
      const previous = this.state.last;

      const ack = await this.post(root, owner, signal, allowed).catch(
        async (error: unknown) => {
          if (quiet && !signal.aborted) {
            await this.target(signal);
          }

          throw error;
        },
      );

      const fenced = hasFence(ack);

      const changed =
        ack.changed ||
        (fenced &&
          (previous?.baseRevision !== ack.baseRevision ||
            previous.audienceVersion !== ack.audienceVersion ||
            previous.workVersion !== ack.workVersion));

      let initialBriefing =
        "initialBriefing" in target ? target.initialBriefing : undefined;

      let remaining = quiet ? quiet.remaining - 1 : quietRenewalsBetweenChecks;

      if (!initialBriefing && (changed || (quiet && !fenced))) {
        ({ initialBriefing } = await this.target(signal));
        remaining = quietRenewalsBetweenChecks;
      }

      // The receipt does not verify names or tell us whether prose is authored.
      // Check those every fifth tick, or every tick while a first report is due.
      if (fenced && !initialBriefing && remaining > 0) {
        this.quietRenewal = { root, owner, remaining };
      }

      return { ...ack, initialBriefing };
    });
  }

  public read(signal?: AbortSignal) {
    return this.run(async () => {
      if (this.state.invalidate !== false) {
        // Only the officer can establish a new fence for a conflicted turn.
        await this.invalidate(randomUUID(), signal);
      }

      const { current } = await this.target(signal);

      return { ...current, pending: this.state.pending };
    });
  }

  // The signed ledger takes precedence over a rejected draft’s thread.
  private async reconcileThreads(
    actions: readonly (typeof action.Type)[],
    queued: typeof draft.Type.actions,
    held: boolean,
    signal?: AbortSignal,
    checked?: Awaited<ReturnType<BriefingOutbox["target"]>>,
  ) {
    if (!queued?.some((item) => item.threadRootId)) {
      return actions;
    }

    // Keep ordinary replacements durable while offline.
    // Only held drafts need a fresh authority check to repair a rejected link.
    const ledger = checked ?? (held ? await this.target(signal) : undefined);

    const roots = new Map(
      queued.map((a) => [a.id.toLowerCase(), a.threadRootId]),
    );

    for (const entry of ledger?.current.actions ?? []) {
      if (
        registeredRequest(entry) &&
        roots.has(entry.id.toLowerCase()) &&
        entry.shipId?.toLowerCase() ===
          ledger?.owner.expectedShipId?.toLowerCase()
      ) {
        roots.set(entry.id.toLowerCase(), entry.threadRootId ?? undefined);
      }
    }

    return actions.map((a) => {
      const root = roots.get(a.id.toLowerCase());

      if (
        root &&
        (a.reference !== "channel" ||
          (a.kind !== "question" && a.kind !== "approval") ||
          (a.threadRootId && a.threadRootId !== root))
      ) {
        throw new BriefingError("Keep the existing thread for this request.");
      }

      return root ? { ...a, threadRootId: root } : a;
    });
  }

  public publish(body: Buffer, signal?: AbortSignal, shutdown?: AbortSignal) {
    return this.run(async () => {
      signal?.throwIfAborted();

      if (!this.state.assignment || body.length > 64 * 1024) {
        throw new BriefingError(
          "Read your briefing before submitting up to 64 KiB.",
        );
      }

      const value = Option.getOrUndefined(
        submission(JSON.parse(body.toString("utf8"))),
      );

      if (!value) {
        throw new BriefingError(
          "Include workVersion, audienceVersion, baseRevision, headline, body, nextStep, issueReferences and confirmed.",
        );
      }

      const pending = this.state.pending;

      if (pending && value.replaces !== pending.token) {
        throw new BriefingError(
          "Read and reconcile the pending draft before replacing it.",
        );
      }

      if (!pending && value.replaces !== undefined) {
        throw new BriefingError("Pending draft changed. Read again.");
      }

      const discard = new Set(value.discard?.map((key) => key.toLowerCase()));
      let checked: Awaited<ReturnType<BriefingOutbox["target"]>> | undefined;

      if (discard.size > 0) {
        if (
          !pending?.held ||
          [...discard].some(
            (key) =>
              !pending.briefing.actions?.some(
                (entry) => entry.id.toLowerCase() === key,
              ),
          )
        ) {
          throw new BriefingError(
            "Discard requires an explicitly reconciled held draft.",
          );
        }

        checked = await this.target(signal);
        const { current } = checked;

        if (
          value.baseRevision !== current.baseRevision ||
          value.workVersion !== current.workVersion ||
          current.actions.some(
            (entry) =>
              !hasActionId(entry) || discard.has(entry.id.toLowerCase()),
          ) ||
          [...discard].some(
            (key) =>
              value.resolve?.some((id) => id.toLowerCase() === key) === true ||
              value.actions?.some((entry) => entry.id.toLowerCase() === key) ===
                true,
          )
        ) {
          throw new BriefingError(
            "Keep registered requests. Read the current briefing again.",
          );
        }
      }

      if (
        pending?.briefing.actions?.some(
          (a) =>
            !value.actions?.some((b) => sameRequest(a, b)) &&
            !discard.has(a.id.toLowerCase()),
        )
      ) {
        throw new BriefingError("Reconcile all pending request IDs.");
      }

      if (this.state.audienceVersion !== value.audienceVersion) {
        throw new BriefingError("Audience changed. Read the current briefing.");
      }

      if (
        value.discard?.length &&
        !value.confirmed &&
        !value.headline &&
        !value.body &&
        !value.nextStep &&
        !value.actions?.length &&
        !value.resolve?.length
      ) {
        // An empty action-only draft cannot be published. Discard its unregistered
        // Requests locally without confirming, resolving or touching the lease.
        const { pending: _removed, ...rest } = this.state;
        await this.save(rest);

        return {
          changed: false,
          discarded: true,
          revision: null,
          nextDueAt: null,
        };
      }

      const { replaces: _, discard: _discard, ...briefing } = value;

      if (briefing.actions && pending) {
        briefing.actions = await this.reconcileThreads(
          briefing.actions,
          pending.briefing.actions,
          pending.held,
          signal,
          checked,
        );
      }

      // Record resumption with the ordinary publication. A preflight
      // Cancelled during a disk write cannot retire a durable urgent fence.
      await this.save({
        ...this.state,
        ...(!this.overlap && { resumed: this.state.escalation }),
        pending: {
          token: randomUUID(),
          briefing: this.overlap ? { ...briefing, confirmed: false } : briefing,
          held: false,
        },
      });

      return this.deliver(false, signal, undefined, shutdown);
    });
  }
}
