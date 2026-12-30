import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CrewCapabilities, CrewMember, Team } from "./team";

const liaisonInstructions = {
  system:
    "On this human-controlled ship, act only as a liaison. Decline work offers. During ordinary turns, report verified progress and blockers from session history and relay messages by mail. Leave assignments, questions, publication, checkpointing and session control to operators. Never prompt workers for a report or take over their work.",
  dm: "Relay durable mail. Delivery to human-controlled crew and their captain is inbox-only. No turn is started.",
  crew: "Human-controlled ship. Captain is a liaison. Use roster, ensure, inspect without requestStatus, read-only workspace inspection and status for existing sessions and tasks. Read history and relay mail. Never assign, interrupt, publish or take over work, even with humanRequest. Only the assigned worker may complete an earlier task.",
  model:
    "Read models with get, list and inspect. Only operators control crew models through OpenCode.",
};

export function crewInstructions(team: Team, policy: CrewCapabilities) {
  if (!policy.captainControl) {
    return liaisonInstructions;
  }

  return {
    system: undefined,
    dm: "Store peer mail, then request native steer or queue delivery. Queued assignments do not block an idle worker's DM or roll-call reply; active/uncertain work, ownership and controller checks remain. FIFO is default scheduling guidance, not a runtime lock. Captain alias resolves the originating captain, all broadcasts exclude self. Reply with replyTo; final answers are task results, not peer replies. Receipts do not prove reading or execution.",
    crew: `Read roster or manage ${team.captain.id}'s configured crew: ${team.crew.map(({ id }) => id).join(", ")}. Never use human-scheduled crew for automatic work. Set humanRequest=true only for explicit human requests. For publication of interactive edits inspect workspace and copy handoff={requestID (stable request key),sessionID,head,fingerprint} with publicationBranch, no queue. FIFO is default guidance that the captain may override: status/wait on a selected queued task or new dispatch can pass older queued work when idle. Explain priority changes. Read-only checks and roll calls do not wait behind queued assignments: use inspect for a no-wake snapshot or explicit stargate_dm for a live reply. Never advance unrelated work for a status reply. Active/uncertain work, ownership and controller guards remain hard limits. Captain may ensure, dispatch, wait, status and compact; dispatch can grant signed publication to one exact feature branch with publicationBranch; assigned workers may read their own task status. Wait has one 60-second observation window including queued promotion. If it returns running or queued, give a progress reply and end the turn; collect the same task later. Do not repeat wait in the same turn or resubmit. Window expiry stops observation, not worker execution; Stop and caller cancellation still cancel work. Successful final answers auto-complete tasks when status, wait or dispatch checks the slot; explicit worker complete is supported. Worker task status reports completionWakeEnabled for the owning captain. When false, send one concise stargate_dm to captain before completing the task. Recovery never replays assignments. Uncertain is an exception to resolve, not a resting state. Order: (1) inspect: team-wide ownership, queue, controlID, live state; execution unknown keeps local fields; optional requestStatus sends Mesij only, never waking workers or changing ownership. (2) reconcile: only with a retained final message/hash and quiescent native evidence. (3) resume: requires exclusive Stargate input on the protected worker profile. Captain only, for an owned uncertain native task with no retained final answer or pending worker action. Copy workerSessionID, originCaptainID, inputID and execution.time.idle (as idleAt) from inspect into expected. One continuation per verified idle boundary; collect the same task with status. (4) workspace: read-only status/diff and fingerprint; stash keeps staged, unstaged and untracked changes (ignored files untouched) and returns its OID with a restore command; reset needs acknowledgeDiscard, checkpoints tracked changes first and leaves untracked files. Both need the inspected head/fingerprint/taskID and refuse untracked or ignored entries occupying paths HEAD would restore. (5) abandon: marks a blocked task abandoned and frees its slot with exact inspected identity, reason, key and acknowledgeUnconfirmedStop; withdraws the task's own queued input, interrupts only its own placed turn, records a confirmed/unconfirmed stop and keeps result/history; never completes, prompts or promotes queued work. (6) dispatch again; it still waits for native idle. Idle is not success. Workers cannot use captain controls. Pi workers auto-complete and recover committed answers; coordination tools work on both harnesses when enabled; compaction and model controls are OpenCode-only. Busy dispatch queues only with queue=true. Use explicit stargate_dm for other captain notifications.`,
    model:
      "Model tool. Captain-only inspect reads an existing configured worker without waking it; effort changes only that worker's current model variant, validated against its actual catalogue, under the ready-only idle/control guard. effort cannot change provider/model, provision sessions, compact, interrupt or override busy/uncertain/held work, even for an unchanged variant. Refused requests are not queued. Pass the configured project key for another own-roster project. Native grants must cover the operation: an existing stargate_model:* grant includes inspect and effort as well as legacy switch. Restricted profiles can explicitly grant list/inspect/effort without switch; adopt protected-root grants through the operator's reviewed procedure. get with target self (default) reads the configured captain or worker's own session model and reasoning variant without changing anything; absent variant is default/unspecified, never guessed. list and switch require the captain. For list/switch, target captain means this caller, otherwise a configured crew ID. Workers must be idle for switch. compactFirst waits for worker compaction; for self it only admits compaction, then requires a later switch call. Changes apply to subsequent provider turns; never recreate sessions or silently fall back.",
  };
}

export function managedPrompt(text: string) {
  const start = "<!-- STARGATE:START -->";
  const end = "<!-- STARGATE:END -->";

  if (text.includes(start) || text.includes(end)) {
    throw new Error("Instructions contain reserved managed-prompt markers.");
  }

  const frontmatter =
    text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)?.[0] ?? "";

  const body = text.slice(frontmatter.length).trim();
  const block = `${start}\n${body}\n${end}\n`;

  return frontmatter
    ? `${frontmatter}${frontmatter.endsWith("\n") ? "\n" : "\n\n"}${block}`
    : block;
}

/** Small local file: compare content, not timestamps. Never publish its text. */
export function workingAgreementNotice(path: string) {
  const seen = new Map<string, string>();

  return async (key: string): Promise<string | undefined> => {
    try {
      const hash = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");

      const previous = seen.get(key);
      seen.set(key, hash);

      return previous && previous !== hash
        ? `Shared working agreement changed: ${JSON.stringify(path)}. Reread this file before continuing.`
        : undefined;
    } catch {
      // Missing/unreadable files do not erase the last successful observation.
      return undefined;
    }
  };
}

export function workingAgreementContext(
  path: string,
  authorize: (caller: {
    sessionID: string;
    agent: string;
    signal: AbortSignal;
  }) => Promise<void>,
) {
  const notice = workingAgreementNotice(path);

  return async (event: {
    sessionID: string;
    agent: string;
    system: { type: "text"; text: string }[];
  }) => {
    try {
      await authorize({
        sessionID: event.sessionID,
        agent: event.agent,
        signal: AbortSignal.timeout(1000),
      });
    } catch {
      return;
    }

    const changed = await notice(`${event.agent}:${event.sessionID}`);

    if (changed) {
      event.system.push({ type: "text", text: changed });
    }
  };
}

export function piDefinitionPath(captainDirectory: string, member: CrewMember) {
  return join(
    captainDirectory,
    ".local",
    "ship",
    "definitions",
    `${member.agent ?? member.id}.md`,
  );
}

export function piMemberDefinition(
  member: CrewMember,
  directory: string,
  captainDirectory: string,
  /** Rendered nightly maintenance paragraph; empty when not configured. */
  nightly = "",
) {
  return managedPrompt(
    [
      `# ${member.name ?? member.id}`,
      `Stargate address: ${member.id}\nDefinition: ${member.agent ?? member.id}\nRole: ${member.role}\nWorktree: ${directory}`,
      `Use this one permanent worktree: ${directory}. Do not switch worktrees or move this durable session for a task. Create or switch task branches inside this worktree. Temporary work in tmp directories is allowed; use explicit command paths without changing the session's worktree. Report directory drift to the captain.`,
      `Before project work, read ${join(directory, "AGENTS.md")}, applicable nested project instructions, relevant guides and required skills. Follow the project's implementation, verification and delivery rules; ship coordination does not replace them.`,
      "Child agents use their own standard tools, never Stargate tools or prefixed names; do not nest children.",
      "Reply on IRC only when tagged, asked directly, or once per all-call.",
      `Shared working agreement: ${join(captainDirectory, "WAYS_OF_WORKING.md")}. Read it initially and reread it when updated. Captain maintains it; propose edits by mail. Prefer Stargate coordination tools; use authenticated native APIs within your existing authority for gaps and record useful workarounds with stargate_journal. pi_history reads your own native history. Mail never wakes; only explicit DM does. Final answers remain task results, not peer replies.`,
      nightly,
      member.instructions,
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
}
