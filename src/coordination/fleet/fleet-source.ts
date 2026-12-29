import { createHash } from "node:crypto";
import type { PromptSourceContext } from "../../backends/backend";
import type { FleetJob } from "./protocol";

/** Immutable source identity; content and authority live only in the ledger. */
export function fleetSourceReference(
  transport: "teams" | "irc",
  namespace: string,
  channel: string,
  messageID: string,
) {
  return `${transport}-${createHash("sha256")
    .update(JSON.stringify([namespace, channel, messageID]))
    .digest("hex")}`;
}

export function fleetResultSource(job: {
  fleet?: FleetJob | undefined;
}): PromptSourceContext["source"] | undefined {
  if (job.fleet?.kind !== "result") {
    return;
  }

  const result = job.fleet.completion;
  const reference = `fleet-result-${result.dispatchID}`;

  return {
    transport: "fleet",
    authority: "agent",
    reference,
    user: result.actor,
    sender: "captain",
    channel: result.channel,
    thread: result.inputID ?? reference,
    message: reference,
  };
}

export function isCheckIn(event?: string) {
  return /^stargate-checkin-[a-f0-9-]{36}$/u.test(event ?? "");
}

export const initialBriefingPrefix = "stargate-initial-briefing-";

export function initialBriefingPlacement(event: string | undefined) {
  const placement = event?.startsWith(initialBriefingPrefix)
    ? event.slice(initialBriefingPrefix.length)
    : undefined;

  return placement && /^[0-9a-f]{64}$/u.test(placement) ? placement : undefined;
}

export const morningSummaryTag = "+stargate/morning-summary";

/** Local gateway work has no wire message ID or human authority. */
export function isMorningSummaryID(eventId: string | undefined) {
  return /^stargate-morning-summary-\d{4}-\d{2}-\d{2}$/u.test(eventId ?? "");
}

export const assignmentEscalationPrefix = "stargate-assignment-escalation-";

export function assignmentEscalationCycle(eventId: string | undefined) {
  const cycle = eventId?.startsWith(assignmentEscalationPrefix)
    ? eventId.slice(assignmentEscalationPrefix.length)
    : "";

  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(cycle)
    ? cycle
    : undefined;
}
