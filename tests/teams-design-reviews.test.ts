import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, test } from "bun:test";
import {
  flockCommand,
  setDefaultLockCommandForTests,
} from "../src/lib/unix-socket";
import {
  approvalCard,
  screenshotByteBudget,
} from "../src/transports/teams/design-approval-card";
import {
  designAnswer,
  referencedDesignAnswer,
  TeamsDesignReviews,
} from "../src/transports/teams/design-reviews";
import {
  ConnectorClient,
  ConnectorError,
  type OutgoingActivity,
} from "../src/transports/teams/connector";
import {
  activity,
  APP_ID,
  HUMAN,
  OTHER_HUMAN,
  registrationFixture,
  TENANT_ID,
} from "./teams-support";
import { ownership } from "./subspace-fixture";

const decision = {
  projectId: "00000000-0000-4000-8000-000000000001",
  decisionId: "00000000-0000-4000-8000-000000000002",
  documentId: "00000000-0000-4000-8000-000000000003",
  decisionVersion: 6,
  designRevision: 4,
  identifier: "D-00042-ABC",
  issue: "ABC-17",
  document: "ABC-DOC-8",
  previewUrl: "https://preview.example.com/fixture",
};

const screenshot = {
  mime: "image/png",
  base64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOY0BQAAAMIAWO04Bz3AAAAAElFTkSuQmCC",
};

test("reads only an explicit approval or a request with revision notes", () => {
  expect(designAnswer(" Approve  ")).toEqual({
    optionId: "approve-design",
    revisionNotes: null,
  });
  expect(
    designAnswer("Request changes: Increase contrast.\nShow the empty state."),
  ).toEqual({
    optionId: "request-changes",
    revisionNotes: "Increase contrast.\nShow the empty state.",
  });

  for (const text of [
    "yes",
    "I approve it",
    "Approve other work",
    "Request changes:",
    "Approve\nRequest changes: x",
    `Request changes: ${"x".repeat(2001)}`,
  ]) {
    expect(designAnswer(text)).toBeUndefined();
  }
});

test("an explicit reference binds a reply without platform reply metadata", () => {
  expect(referencedDesignAnswer("Approve D-00042-ABC v2")).toEqual({
    identifier: "D-00042-ABC",
    version: 2,
    choice: { optionId: "approve-design", revisionNotes: null },
  });
  expect(
    referencedDesignAnswer(
      "Request changes D-00042-ABC v2: Show the error state.",
    )?.choice.revisionNotes,
  ).toBe("Show the error state.");
  expect(referencedDesignAnswer("Approve D-00042-ABC")).toBeUndefined();
  expect(
    referencedDesignAnswer("Approve D-00042-ABC v2: Ignore another message"),
  ).toBeUndefined();
});

test.each(["definite", "uncertain"] as const)(
  "keeps approval closed after a %s second screenshot failure",
  async (failure) => {
    const directory = mkdtempSync(join(homedir(), ".teams-design-test-"));
    const socket = join(directory, "relay");
    const db = new Database(":memory:");

    const received: unknown[] = [];

    const relay = Bun.serve({
      unix: socket,
      async fetch(request) {
        const path = new URL(request.url).pathname;

        if (path.endsWith("/teams-design-requests")) {
          return Response.json({ items: [decision] });
        }

        if (path.endsWith("/evidence")) {
          return Response.json({ screenshots: [screenshot, screenshot] });
        }

        received.push(await request.json());

        return new Response(null, { status: 204 });
      },
    });

    try {
      chmodSync(socket, 0o660);
      let now = Date.now();
      const conversation = "design-review-group";

      const design = new TeamsDesignReviews(
        db,
        {
          fleetId: decision.projectId,
          tenant: TENANT_ID,
          conversation,
          relaySocket: socket,
          previewHost: "preview.example.com",
        },
        () => now,
      );

      design.rememberGroup(
        activity({
          conversation: {
            id: conversation,
            conversationType: "channel",
            tenantId: TENANT_ID,
          },
        }),
        HUMAN,
      );
      expect(design.group()).toBeNull();
      design.rememberGroup(
        activity({
          conversation: {
            id: conversation,
            conversationType: "groupChat",
            tenantId: TENANT_ID,
          },
        }),
        HUMAN,
      );
      expect(design.group()?.user).toBe(HUMAN);

      const signal = new AbortController().signal;
      const sent: OutgoingActivity[] = [];

      const answer = activity({
        id: "human-reply",
        replyToId: "post-1",
        timestamp: new Date(now + 20_000).toISOString(),
        text: "Approve",
        conversation: {
          id: conversation,
          conversationType: "groupChat",
          tenantId: TENANT_ID,
        },
      });

      const beforeReceipt = {
        ...answer,
        id: "before-first-receipt",
        timestamp: new Date(now + 35_000).toISOString(),
      };

      const beforeReceiptOutcomes: Promise<string | undefined>[] = [];

      const send = async (item: OutgoingActivity) => {
        sent.push(item);

        if (sent.length === 1) {
          now += 10_000;
          beforeReceiptOutcomes.push(
            design.answer(beforeReceipt, HUMAN, signal),
            design.answer(
              {
                ...beforeReceipt,
                id: "unrelated-reply",
                replyToId: "unrelated-post",
              },
              HUMAN,
              signal,
            ),
          );

          if (failure === "definite") {
            await Bun.sleep(300);
          }
        }

        if (sent.length === 2) {
          if (failure === "definite") {
            throw new ConnectorError("Fixture refusal", 429);
          }

          return;
        }

        return `post-${sent.length}`;
      };

      await design.poll(send, signal);

      expect(await Promise.all(beforeReceiptOutcomes)).toEqual([
        failure === "definite" ? "retry" : "waiting",
        failure === "definite" ? "retry" : undefined,
      ]);
      expect(await design.answer(answer, HUMAN, signal)).toBe("waiting");
      expect(await design.answer(answer, HUMAN, signal)).toBe("duplicate");
      expect(received).toHaveLength(0);

      now += 10_000;

      const skewed = {
        ...answer,
        id: "skewed-clock-reply",
        timestamp: new Date(now + 20_000).toISOString(),
      };

      expect(await design.answer(skewed, HUMAN, signal)).toBe("waiting");
      now += 10_001;
      await design.poll(send, signal);

      if (failure === "uncertain") {
        expect(sent).toHaveLength(2);
        expect(await design.answer(answer, HUMAN, signal)).toBe("duplicate");
        expect(received).toHaveLength(0);

        return;
      }

      expect(sent).toHaveLength(3);
      expect(sent[0]?.text).toContain("preview.example.com/fixture");
      expect(sent[2]?.replyToId).toBe("post-1");
      expect(
        await design.answer({ ...answer, id: "stale-reply" }, HUMAN, signal),
      ).toBe("stale");
      expect(await design.answer(beforeReceipt, HUMAN, signal)).toBe(
        "duplicate",
      );
      expect(await design.answer(skewed, HUMAN, signal)).toBe("duplicate");
      expect(received).toHaveLength(0);
      now += 1000;

      const fresh = {
        ...answer,
        id: "human-reply-after-delivery",
        timestamp: new Date(now).toISOString(),
      };

      expect(await design.answer(fresh, HUMAN, signal)).toBe("recorded");
      expect(await design.answer(fresh, HUMAN, signal)).toBe("duplicate");
      expect(received).toEqual([
        expect.objectContaining({
          decisionId: decision.decisionId,
          requestMessageId: "post-1",
          replyMessageId: "human-reply-after-delivery",
          approverObjectId: HUMAN,
          designRevision: 4,
          decisionVersion: 6,
          optionId: "approve-design",
        }),
      ]);

      now += 7 * 86_400_000;
      expect(
        await design.answer(
          { ...answer, id: "expired-direct-reply" },
          HUMAN,
          signal,
        ),
      ).toBe("stale");
      expect(
        await design.answer(
          {
            ...answer,
            id: "expired-version",
            text: `Request changes ${decision.identifier} v6: Show error state.`,
          },
          HUMAN,
          signal,
        ),
      ).toBe("stale");
    } finally {
      await relay.stop(true);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("the Teams registration consumes stale commands and retries only current humans after restart", async () => {
  const directory = mkdtempSync(join(homedir(), ".teams-design-test-"));
  const socket = join(directory, "relay");
  const openingReceipt = Promise.withResolvers<void>();

  const fixture = registrationFixture({
    fleet: true,
    async beforeSend(message) {
      if (message.attachments?.length) {
        await openingReceipt.promise;
      }
    },
  });

  const { config } = fixture;

  const conversation = {
    id: "allowed-channel",
    conversationType: "groupChat",
    tenantId: TENANT_ID,
  } as const;

  const submitted: string[] = [];
  let relayAvailable = false;
  const retried = Promise.withResolvers<void>();

  const relay = Bun.serve({
    unix: socket,
    async fetch(request) {
      const path = new URL(request.url).pathname;

      if (path.endsWith("/teams-design-requests")) {
        return Response.json({ items: [decision] });
      }

      if (path.endsWith("/evidence")) {
        return Response.json({ screenshots: [screenshot] });
      }

      const payload = (await request.json()) as { approverObjectId: string };
      submitted.push(payload.approverObjectId);

      if (!relayAvailable) {
        return new Response(null, { status: 503 });
      }

      if (payload.approverObjectId === HUMAN) {
        retried.resolve();
      } else {
        return new Response(null, { status: 403 });
      }

      return new Response(null, { status: 204 });
    },
  });

  if (!Bun.which("flock") && ownership.lockCommand) {
    setDefaultLockCommandForTests(ownership.lockCommand);
  }

  try {
    chmodSync(socket, 0o660);
    const policy = config.fleetPolicy;
    expect(policy).toBeDefined();

    if (!policy) {
      throw new Error("Missing fixture fleet policy");
    }

    config.fleetPolicy = { ...policy, humanAccounts: [HUMAN, OTHER_HUMAN] };
    config.designReviews = {
      fleetId: decision.projectId,
      conversation: conversation.id,
      relaySocket: socket,
    };
    config.socketPath = join(
      realpathSync(dirname(config.socketPath)),
      basename(config.socketPath),
    );
    await fixture.reopen();

    const group = activity({
      conversation,
      from: { id: "29:other-human", aadObjectId: OTHER_HUMAN },
      entities: [{ type: "mention", mentioned: { id: `28:${APP_ID}` } }],
    });

    expect(await fixture.registration.accept(group)).toBe(true);

    const stale = {
      ...group,
      id: "missing-version",
      text: `Request changes ${decision.identifier} v5: Show error state.`,
    };

    expect(await fixture.registration.accept(stale)).toBe(true);
    expect(
      fixture.store.jobByEvent(
        fixture.registration.key,
        `${conversation.id}:${stale.id}`,
      ),
    ).toBeFalsy();
    expect(
      fixture.sent.some(({ activity }) =>
        activity.text?.includes(
          "couldn't match this reply to a current review",
        ),
      ),
    ).toBe(true);

    await fixture.registration.start(() => true);

    for (
      let attempt = 0;
      attempt < 100 &&
      !fixture.sent.some(({ activity }) =>
        activity.text?.includes("version 6"),
      );
      attempt++
    ) {
      await Bun.sleep(10);
    }

    expect(
      fixture.sent.some(({ activity }) => activity.text?.includes("version 6")),
    ).toBe(true);

    const openingIndex = fixture.sent.findIndex(({ activity }) =>
      activity.text?.includes("version 6"),
    );

    const early = {
      ...group,
      id: "early-revision-reply",
      replyToId: `reply-${openingIndex + 1}`,
      text: "Request changes: Show the error state.",
    };

    const earlyEvent = `${conversation.id}:${early.id}`;

    await expect(fixture.registration.accept(early)).rejects.toThrow(
      "Teams design opening receipt is pending",
    );
    expect(
      fixture.store.jobByEvent(fixture.registration.key, earlyEvent),
    ).toBeFalsy();
    openingReceipt.resolve();
    expect(await fixture.registration.accept(early)).toBe(true);
    expect(
      fixture.store.jobByEvent(fixture.registration.key, earlyEvent),
    ).toBeFalsy();

    const reply = {
      ...group,
      from: { id: "29:human", aadObjectId: HUMAN },
      text: `Approve ${decision.identifier} v6`,
      timestamp: new Date().toISOString(),
    };

    for (let index = 0; index < 4; index++) {
      expect(
        await fixture.registration.accept({
          ...reply,
          id: `revoked-reply-${index}`,
          from: group.from,
        }),
      ).toBe(true);
    }

    const revokedReplies = Array.from({ length: 4 }, () => OTHER_HUMAN);

    expect(
      await fixture.registration.accept({ ...reply, id: "authorised-reply" }),
    ).toBe(true);
    expect(submitted).toEqual([...revokedReplies, HUMAN]);

    config.fleetPolicy = { ...policy, humanAccounts: [HUMAN] };
    config.designReviews = { ...config.designReviews, approvalCards: true };
    await fixture.reopen();
    relayAvailable = true;
    await fixture.registration.start(() => true);
    await Promise.race([
      retried.promise,
      Bun.sleep(2000).then(() => {
        throw new Error("The authorised Teams reply was not retried");
      }),
    ]);
    expect(submitted).toEqual([...revokedReplies, HUMAN, HUMAN]);

    const cardIndex = fixture.sent.findIndex(({ activity }) =>
      activity.attachments?.some(
        ({ contentType }) =>
          contentType === "application/vnd.microsoft.card.adaptive",
      ),
    );

    const card = fixture.sent[cardIndex]?.activity.attachments?.[0];

    if (card?.contentType !== "application/vnd.microsoft.card.adaptive") {
      throw new Error("Expected delivered approval card");
    }

    const actions = card.content["actions"] as {
      data: { reviewToken: string };
    }[];

    const invoke = {
      ...reply,
      id: "approval-invoke",
      type: "invoke",
      name: "adaptiveCard/action",
      replyToId: `reply-${cardIndex + 1}`,
      value: { trigger: "manual", action: { ...actions[0] } },
    };

    expect(
      await fixture.registration.acceptAuthenticatedActivity({
        ...invoke,
        from: group.from,
      }),
    ).toMatchObject({
      value: "You cannot use this approval control.",
    });
    expect(submitted).toEqual([...revokedReplies, HUMAN, HUMAN]);

    config.access.users = [HUMAN];
    config.participants = {
      users: [OTHER_HUMAN],
      channels: [conversation.id],
      backend: { url: "http://127.0.0.1:4097", directory, headersEnv: {} },
      issueIntake: false,
    };
    await fixture.reopen();
    expect(
      await fixture.registration.acceptAuthenticatedActivity({
        ...invoke,
        id: "restricted-approval-invoke",
        from: group.from,
      }),
    ).not.toMatchObject({ value: "Your decision is recorded in Subspace." });
    expect(submitted).toEqual([...revokedReplies, HUMAN, HUMAN, OTHER_HUMAN]);
    expect(
      await fixture.registration.acceptAuthenticatedActivity(invoke),
    ).toMatchObject({
      value: "Your decision is recorded in Subspace.",
    });
    expect(submitted).toEqual([
      ...revokedReplies,
      HUMAN,
      HUMAN,
      OTHER_HUMAN,
      HUMAN,
    ]);

    config.projectChatAccess = {
      baseUrl: "https://policy.example.test/project-chat",
      signingKeyPath: "/missing-test-project-signing-key.pem",
      tokenEnv: "TEST_UNUSED_PROJECT_CHAT_BEARER",
      headersEnv: {},
      routes: [
        {
          conversation: conversation.id,
          conversationKind: "groupChat",
          id: crypto.randomUUID(),
          generation: crypto.randomUUID(),
        },
      ],
    };
    await fixture.reopen();
    const sent = fixture.sent.length;
    const relayCalls = submitted.length;

    expect(
      await fixture.registration.accept({
        ...stale,
        id: "approval-text-after-project-enrolment",
        from: reply.from,
        entities: [],
      }),
    ).toBe(true);
    expect(fixture.sent.length).toBe(sent);
    expect(submitted.length).toBe(relayCalls);
  } finally {
    openingReceipt.resolve();
    await fixture.close();
    setDefaultLockCommandForTests(flockCommand);
    await relay.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["delivered", "refused", "unconfirmed", "legacy"] as const)(
  "keeps design replies safe for %s card delivery",
  async (delivery) => {
    const directory = mkdtempSync(join(homedir(), ".teams-design-card-"));
    const socket = join(directory, "relay");
    const db = new Database(":memory:");
    const received: unknown[] = [];

    const relay = Bun.serve({
      unix: socket,
      async fetch(request) {
        const path = new URL(request.url).pathname;

        if (path.endsWith("/teams-design-requests")) {
          return Response.json({ items: [decision] });
        }

        if (path.endsWith("/evidence")) {
          return Response.json({ screenshots: [screenshot, screenshot] });
        }

        received.push(await request.json());

        return new Response(null, { status: 204 });
      },
    });

    try {
      chmodSync(socket, 0o660);

      const conversation = {
        id: "design-review-group",
        conversationType: "groupChat",
        tenantId: TENANT_ID,
      } as const;

      let now = Date.now();
      const signal = new AbortController().signal;

      const audit: string[][] = [];

      const options = {
        fleetId: decision.projectId,
        tenant: TENANT_ID,
        conversation: conversation.id,
        relaySocket: socket,
        previewHost: "preview.example.com",
        auditDecision: (reference: string, outcome: string) => {
          audit.push([reference, outcome]);
        },
      };

      const design = new TeamsDesignReviews(
        db,
        { ...options, approvalCards: true },
        () => now,
      );

      if (delivery === "legacy") {
        const previous = new TeamsDesignReviews(db, options, () => now);
        let screenshots = 0;
        await previous.poll(async () => `screenshot-${++screenshots}`, signal);
        expect(screenshots).toBe(2);
      }

      const messages: OutgoingActivity[] = [];
      let earlyText: ReturnType<TeamsDesignReviews["answer"]> | undefined;

      const earlyClick = (reviewToken: string) =>
        ({
          ...activity({ id: "early-click", conversation, replyToId: "card" }),
          type: "invoke",
          name: "adaptiveCard/action",
          value: {
            trigger: "manual",
            action: {
              type: "Action.Execute",
              verb: "approveDesign",
              data: { reviewToken },
            },
          },
        }) as const;

      await design.poll(async (outgoing) => {
        messages.push(outgoing);

        if (messages.length === 1) {
          const card = outgoing.attachments?.[0];

          if (card?.contentType !== "application/vnd.microsoft.card.adaptive") {
            throw new Error("Expected a design approval card");
          }

          const actions = card.content["actions"] as {
            data: { reviewToken: string };
          }[];

          const token = actions[0]?.data.reviewToken;

          if (!token) {
            throw new Error("Expected a persisted review token");
          }

          expect(
            await design.answerCard(earlyClick(token), HUMAN, signal),
          ).toBe("waiting");

          if (delivery === "delivered") {
            earlyText = design.answer(
              activity({
                id: "early-text",
                conversation,
                replyToId: "card",
                text: "Approve",
              }),
              HUMAN,
              signal,
            );
          }

          now += 1000;

          if (delivery === "refused" || delivery === "unconfirmed") {
            return delivery === "refused" ? null : undefined;
          }
        }

        return "card";
      }, signal);

      expect(
        messages.map((message) => message.attachments?.[0]?.contentType),
      ).toEqual(["application/vnd.microsoft.card.adaptive"]);

      if (delivery === "delivered") {
        expect(await earlyText).toBe("waiting");
        expect(received).toEqual([]);
      }

      if (delivery === "refused") {
        const restarted = new TeamsDesignReviews(
          db,
          { ...options, approvalCards: true },
          () => now,
        );

        const reply = activity({
          id: "text-fallback",
          conversation,
          text: "Approve D-00042-ABC v6",
          timestamp: new Date(now).toISOString(),
        });

        expect(await restarted.answer(reply, HUMAN, signal)).toBe("waiting");
        expect(received).toEqual([]);
        const retried: OutgoingActivity[] = [];
        await restarted.poll(async (outgoing) => {
          retried.push(outgoing);

          return "card";
        }, signal);
        expect(retried).toEqual(messages);
        expect(
          await restarted.answer(
            { ...reply, id: "text-fallback-after-retry" },
            HUMAN,
            signal,
          ),
        ).toBe("recorded");
        expect(received).toEqual([
          expect.objectContaining({
            requestMessageId: "card",
            optionId: "approve-design",
          }),
        ]);

        return;
      }

      const attachment = messages[0]?.attachments?.[0];

      if (
        attachment?.contentType !== "application/vnd.microsoft.card.adaptive"
      ) {
        throw new Error("Expected an approval card");
      }

      const actions = attachment.content["actions"] as {
        data: { reviewToken: string };
        type: string;
        card?: { body: unknown[]; actions: unknown[] };
      }[];

      const token = actions[0]?.data.reviewToken;

      if (!token) {
        throw new Error("Expected a persisted review token");
      }

      if (delivery === "unconfirmed") {
        const restarted = new TeamsDesignReviews(
          db,
          { ...options, approvalCards: true },
          () => now,
        );

        let sends = 0;
        await restarted.poll(async () => {
          sends++;

          return "unexpected-post";
        }, signal);
        expect(sends).toBe(0);

        const click = earlyClick(token);

        const earlyReply = activity({
          id: "before-card-receipt",
          conversation,
          replyToId: "another-chat-message",
          text: "Approve",
        });

        expect(
          await restarted.answer(earlyReply, HUMAN, signal),
        ).toBeUndefined();
        expect(
          await restarted.answer(
            {
              ...earlyReply,
              id: "versioned-before-card-receipt",
              text: "Approve D-00042-ABC v6",
            },
            HUMAN,
            signal,
          ),
        ).toBe("waiting");
        expect(received).toEqual([]);
        expect(
          await restarted.answerCard(
            { ...click, replyToId: undefined },
            HUMAN,
            signal,
          ),
        ).toBe("useTracker");
        expect(await restarted.answerCard(click, HUMAN, signal)).toBe(
          "recorded",
        );

        const textReply = activity({
          id: "text-to-card",
          conversation,
          replyToId: "card",
          text: "Request changes: later response",
          timestamp: new Date(now).toISOString(),
        });

        expect(await restarted.answer(textReply, HUMAN, signal)).toBe(
          "recorded",
        );
        expect(received).toEqual([
          expect.objectContaining({
            requestMessageId: "card",
            replyMessageId: "early-click",
          }),
          expect.objectContaining({
            requestMessageId: "card",
            replyMessageId: "text-to-card",
            optionId: "request-changes",
          }),
        ]);
        const closed: OutgoingActivity[] = [];
        await restarted.poll(async (outgoing, replaceActivityId) => {
          expect(replaceActivityId).toBe("card");
          closed.push(outgoing);
        }, signal);
        expect(closed).toHaveLength(1);
        expect(closed[0]?.attachments?.[0]).toMatchObject({
          content: { fallbackText: "Approved" },
        });

        expect(audit).toEqual([["D-00042-ABC", "approved"]]);

        return;
      }

      expect(actions.map((action) => action.type)).toEqual([
        "Action.Execute",
        "Action.ShowCard",
      ]);
      expect(actions[0]).toMatchObject({
        verb: "approveDesign",
        associatedInputs: "none",
      });
      expect(actions[1]?.card).toMatchObject({
        body: [
          expect.objectContaining({
            type: "Input.Text",
            id: "revisionNotes",
            isRequired: true,
          }),
        ],
        actions: [
          expect.objectContaining({
            verb: "requestDesignChanges",
            associatedInputs: "auto",
            data: { reviewToken: token },
          }),
        ],
      });

      const body = attachment.content["body"] as {
        type: string;
        url?: string;
        text?: string;
      }[];

      expect(body.some((element) => element.type === "Input.Text")).toBe(false);
      expect(
        body.some((element) =>
          element.text?.includes("Approve D-00042-ABC v6"),
        ),
      ).toBe(true);
      expect(
        body
          .filter((element) => element.type === "Image")
          .map((image) => image.url),
      ).toEqual(
        delivery === "legacy"
          ? []
          : Array(2).fill(`data:image/png;base64,${screenshot.base64}`),
      );
      expect(JSON.stringify(attachment.content)).toContain(decision.previewUrl);

      const invoke = {
        ...activity({ id: "human-invoke", conversation, replyToId: "card" }),
        type: "invoke",
        name: "adaptiveCard/action",
        value: {
          trigger: "manual",
          action: {
            type: "Action.Execute",
            verb: "requestDesignChanges",
            data: { reviewToken: token },
          },
        },
      } as const;

      expect(await design.answerCard(invoke, HUMAN, signal)).toBe(
        "notesRequired",
      );

      const choice = {
        ...invoke.value.action,
        data: {
          reviewToken: token,
          revisionNotes: "Show the failed upload state.",
        },
      };

      const submitted = {
        ...invoke,
        value: { ...invoke.value, action: choice },
      };

      expect(
        await design.answerCard(
          { ...submitted, replyToId: "other-post" },
          HUMAN,
          signal,
        ),
      ).toBe("stale");
      expect(
        await design.answerCard(
          { ...submitted, conversation: { ...conversation, id: "other-chat" } },
          HUMAN,
          signal,
        ),
      ).toBeUndefined();
      expect(audit).toEqual([]);

      if (delivery === "legacy") {
        db.run("DELETE FROM design_review_card_updates");

        const resumed = new TeamsDesignReviews(
          db,
          { ...options, approvalCards: true },
          () => now,
        );

        expect(await resumed.answerCard(submitted, HUMAN, signal)).toBe(
          "recorded",
        );
      } else {
        expect(await design.answerCard(submitted, HUMAN, signal)).toBe(
          "recorded",
        );
      }

      expect(await design.answerCard(submitted, HUMAN, signal)).toBe(
        "duplicate",
      );
      expect(audit).toEqual([["D-00042-ABC", "changes requested"]]);
      expect(received).toEqual([
        expect.objectContaining({
          approverObjectId: HUMAN,
          requestMessageId: delivery === "legacy" ? "screenshot-1" : "card",
          replyMessageId: "human-invoke",
          decisionVersion: 6,
          designRevision: 4,
          optionId: "request-changes",
          revisionNotes: "Show the failed upload state.",
        }),
      ]);
      await design.poll(async (_, replaceActivityId) => {
        expect(replaceActivityId).toBe("card");
        throw new ConnectorError("Fixture refusal", 503);
      }, signal);
      now += 30_001;

      const restarted = new TeamsDesignReviews(
        db,
        { ...options, approvalCards: true },
        () => now,
      );

      const updates: OutgoingActivity[] = [];
      await restarted.poll(async (outgoing, replaceActivityId) => {
        expect(replaceActivityId).toBe("card");
        updates.push(outgoing);
      }, signal);
      expect(updates).toHaveLength(1);
      const updated = updates[0]?.attachments?.[0];
      expect(updated).toMatchObject({
        content: {
          fallbackText: "Changes requested",
          body: [
            ...body.slice(0, -1),
            expect.objectContaining({ text: "Changes requested" }),
          ],
        },
      });

      if (updated?.contentType === "application/vnd.microsoft.card.adaptive") {
        expect(updated.content["actions"]).toBeUndefined();
        expect(JSON.stringify(updated.content)).not.toContain("Text reply");
      }
    } finally {
      await relay.stop(true);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("the card reserves space for the actual mock-up URL and four encoded screenshots", () => {
  const review = {
    ...decision,
    issue: "設計".repeat(100),
    document: "📐".repeat(200),
    previewUrl: `https://preview.example.com/${"📐".repeat(2000)}`,
  };

  const budget = screenshotByteBudget(review, "preview.example.com", 4);
  expect(budget).toBeGreaterThan(0);
  const source = `data:image/jpeg;base64,${Buffer.alloc(budget).toString("base64")}`;

  const card = approvalCard(
    review,
    decision.decisionId,
    "preview.example.com",
    [source, source, source, source],
  );

  expect(JSON.stringify(card).length * 2).toBeLessThan(80_000);
});

test("the Teams connector edits the exact existing activity", async () => {
  const service = "https://smba.trafficmanager.net/emea";

  const request = async (target: RequestInfo | URL, options?: RequestInit) => {
    expect(String(target)).toBe(
      `${service}/v3/conversations/chat%3A1/activities/card%2F2`,
    );
    expect(options?.method).toBe("PUT");
    expect(options?.redirect).toBe("error");
    expect(JSON.parse(String(options?.body))).toEqual({
      type: "message",
      text: "Approved",
      id: "card/2",
    });

    return new Response(null, { status: 204 });
  };

  const connector = new ConnectorClient({
    tokenProvider: {
      invalidate() {},
      async getToken() {
        return "fixture-token";
      },
    },
    fetch: Object.assign(request, { preconnect: fetch.preconnect }),
  });

  await expect(
    connector.sendToConversation(
      service,
      "chat:1",
      { type: "message", text: "Approved" },
      {
        replaceActivityId: "card/2",
      },
    ),
  ).resolves.toEqual({});
});
