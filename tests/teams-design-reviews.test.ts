import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, test } from "bun:test";
import {
  designAnswer,
  referencedDesignAnswer,
  TeamsDesignReviews,
} from "../src/transports/teams/design-reviews";
import {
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
      }

      return new Response(null, { status: 204 });
    },
  });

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
  } finally {
    openingReceipt.resolve();
    await fixture.close();
    await relay.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
});
