import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
import { activity, HUMAN, TENANT_ID } from "./teams-support";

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

      const send = async (item: OutgoingActivity) => {
        sent.push(item);

        if (sent.length === 2) {
          if (failure === "definite") {
            throw new ConnectorError("Fixture refusal", 429);
          }

          return;
        }

        return `post-${sent.length}`;
      };

      const answer = activity({
        id: "human-reply",
        replyToId: "post-1",
        timestamp: new Date(now).toISOString(),
        text: "Approve",
        conversation: {
          id: conversation,
          conversationType: "groupChat",
          tenantId: TENANT_ID,
        },
      });

      await design.poll(send, signal);

      expect(await design.answer(answer, HUMAN, signal)).toBe("waiting");
      expect(received).toHaveLength(0);

      now += 30_001;
      await design.poll(send, signal);

      if (failure === "uncertain") {
        expect(sent).toHaveLength(2);
        expect(await design.answer(answer, HUMAN, signal)).toBe("waiting");
        expect(received).toHaveLength(0);

        return;
      }

      expect(sent).toHaveLength(3);
      expect(sent[0]?.text).toContain("preview.example.com/fixture");
      expect(sent[2]?.replyToId).toBe("post-1");
      expect(await design.answer(answer, HUMAN, signal)).toBe("stale");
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
    } finally {
      await relay.stop(true);
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
