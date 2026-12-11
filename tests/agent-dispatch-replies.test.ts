import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import type { DispatchIssue } from "../src/coordination/fleet/dispatch/api";
import {
  dispatchRequestTurn,
  IrcDispatchMessenger,
} from "../src/coordination/fleet/dispatch/irc";
import { dispatchTag } from "../src/coordination/fleet/dispatch/protocol";
import { issueNoticeGuidance } from "../src/shared/issue-notice";
import { parseMessage } from "../src/transports/irc/protocol";
import { ReplyDispatch } from "../src/coordination/fleet/dispatch/reply-dispatch";
import {
  IrcDeliveryUnconfirmed,
  IrcRecipientChanged,
  IrcSendExpired,
} from "../src/transports/irc/client";

test("the issue reply wake asks for a response on the issue and carries no notice instructions", () => {
  const comment = "00000000-0000-4000-8000-000000000001";
  const text = "@captain: Human issue reply";

  const message = parseMessage(
    `@${dispatchTag}=comment-reply,EX-1,${comment} :admiral PRIVMSG #captain :${text}`,
  );

  if (!message) {
    throw new Error("Missing IRC message");
  }

  const turn = dispatchRequestTurn(message, text);
  expect(turn).toContain(
    `Read comment ${comment} with subspace_get_comment_location`,
  );
  expect(turn).toContain(
    "Respond to the reply on the issue if it asks a question or changes the work.",
  );
  expect(turn).not.toContain(issueNoticeGuidance);
  expect(turn).not.toContain("Blocked");
});

test.each([
  ["an offline captain", undefined, true],
  ["a recipient change", new IrcRecipientChanged(), true],
  ["an expired queued send", new IrcSendExpired(), true],
  ["an unconfirmed send", new IrcDeliveryUnconfirmed(), false],
] as const)(
  "keeps the correct reply delivery state across a restart after %s",
  async (_scenario, firstError, retry) => {
    const dir = await mkdtemp(join(tmpdir(), "dispatch-reply-"));
    const file = join(dir, "replies.sqlite");
    const signal = new AbortController().signal;

    const captain = {
      userId: "captain",
      name: "Captain",
      account: "captain",
      available: true,
      reachable: true,
    };

    const captains = new Map([[captain.userId, captain]]);

    const replyId = "00000000-0000-4000-8000-000000000001";

    const issue: DispatchIssue = {
      id: "issue",
      identifier: "EX-1",
      title: "Test issue",
      projectId: "project",
      version: 1,
      updatedAt: new Date(0).toISOString(),
      assignee: {
        userId: captain.userId,
        kind: "agent",
        rank: "captain",
        fleetId: "fleet",
      },
      readyForAgents: false,
      stateType: "started",
      archived: false,
    };

    const scans: [number, number, string | undefined][] = [];
    const efforts: string[] = [];
    const audit: string[] = [];
    let online = false;
    const log = pino({ level: "silent" });

    const messenger = new IrcDispatchMessenger(
      {
        async waitReady() {},
        async verifiedNick() {
          if (!online && !firstError) {
            throw new Error("No matching online IRC account");
          }

          return captain.account;
        },
        recipientGuard: () => () => true,
        hasCap: () => true,
        budget: () => 400,
        async publish() {
          if (!online && firstError) {
            throw firstError;
          }

          return "reply-message";
        },
        async privmsg() {},
        async send() {},
        inChannel: () => true,
        registered: true,
      },
      "#fleet-command",
      () => true,
      log,
      (receipt) => audit.push(receipt),
    );

    const create = () =>
      new ReplyDispatch(
        file,
        {
          async commentReplies(from, to, cursor) {
            scans.push([from, to, cursor]);

            if (scans.length === 1) {
              return {
                items: [{ comment: replyId, issue: "issue", at: 101 }],
                next: "next",
              };
            }

            return {
              items: [
                { comment: replyId, issue: "issue", at: 101 },
                { comment: "unassigned-reply", issue: "unassigned", at: 102 },
              ],
              next: undefined,
            };
          },
          async issue(id) {
            return id === issue.id ? issue : { ...issue, id, assignee: null };
          },
        },
        {
          async wakeForReply(target, identifier, comment, reserve, signal) {
            efforts.push(`${target.account}:${identifier}:${comment}`);

            return messenger.commentReply(
              target,
              identifier,
              comment,
              "#captain",
              reserve,
              signal,
            );
          },
        },
        (a, b) => a === b,
        log,
      );

    let dispatcher = create();

    try {
      await dispatcher.poll(captains, 100, signal);
      expect(scans).toEqual([]);

      await dispatcher.poll(captains, 200, signal);
      expect(scans).toEqual([[100, 200, undefined]]);
      expect(efforts).toEqual([`captain:EX-1:${replyId}`]);
      expect(audit).toEqual([]);
      dispatcher.close();
      dispatcher = create();
      online = true;

      await dispatcher.poll(captains, 60_300, signal);
      await dispatcher.poll(captains, 60_400, signal);
      expect(scans[1]).toEqual([100, 200, "next"]);
      expect(efforts).toHaveLength(retry ? 2 : 1);
      expect(
        efforts.every((effort) => effort === `captain:EX-1:${replyId}`),
      ).toBe(true);
      expect(audit).toEqual(
        retry
          ? [
              `[dispatch] Subspace reply ${replyId} on EX-1 delivered to captain. subspace-irc:thread/%23captain/reply-message`,
            ]
          : [],
      );
    } finally {
      dispatcher.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
