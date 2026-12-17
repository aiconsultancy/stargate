import { join } from "node:path";
import type { Logger } from "pino";
import {
  type AgentDispatchConfig,
  type IrcConfig,
  agentDispatchTarget,
} from "../../../config";
import {
  agentDispatchActive,
  dispatchPrimaryApi,
} from "../../../config/composition";
import type { IrcShip } from "../../../transports/irc/ship";
import { SubspaceApi } from "./api";
import { AssignedWork, type AssignmentEscalation } from "./assigned-work";
import { AgentDispatcher } from "./dispatcher";
import {
  IrcAssignmentRequests,
  IrcDispatchMessenger,
  assignmentCapacityTag,
  ircDispatchAnswer,
} from "./irc";
import { DispatchLedger } from "./ledger";
import type { AssignmentMode } from "./polling";
import { assignmentControl } from "./protocol";
import { ReplyDispatch } from "./reply-dispatch";

type QueueAssignmentEscalation = (
  input: AssignmentEscalation & {
    botKey: string;
    channel: string;
    account: string;
  },
) => boolean;

/** What the gateway runtime supplies to agent dispatch. */
export type AgentDispatchHost = {
  config: AgentDispatchConfig | undefined;
  irc: readonly IrcConfig[];
  /** The started ship of an IRC registration, by registration ID. */
  ship(
    registration: string,
  ):
    | Pick<
        IrcShip,
        "audit" | "dispatchListener" | "registrations" | "routingConfig"
      >
    | undefined;
  dataDirectory: string;
  /** False once the gateway is closing: nothing more is sent. */
  allowed: () => boolean;
  log: Logger;
  /** Tests only: the Subspace API transport and environment. */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
};

export type AgentDispatchRuntime = {
  /** Worker key, beside the rear admiral registration's own workers. */
  key: string;
  log: Logger;
  run(signal: AbortSignal): Promise<void>;
  close(): void;
};

/**
 * Agent dispatch for this configuration, or undefined when the section is
 * absent or both features are off. Off means nothing is opened, listened to or
 * contacted: no ledger file, no chat listener and no API request.
 */
export function startAgentDispatch(
  host: AgentDispatchHost,
  queueEscalation: QueueAssignmentEscalation,
): AgentDispatchRuntime | undefined {
  const dispatch = host.config;

  if (!agentDispatchActive(dispatch)) {
    return;
  }

  const apiConfig = dispatchPrimaryApi(dispatch);

  const relay = dispatch.decisionOutcomeDms
    ? dispatch.decisionRelay
    : undefined;

  const options = {
    ...(host.fetch && { fetch: host.fetch }),
    ...(host.env && { env: host.env }),
  };

  const decisionApi =
    relay && new SubspaceApi({ ...relay, ...options, decisionRelay: true });

  const api = apiConfig
    ? new SubspaceApi({ ...apiConfig, ...options })
    : decisionApi;

  if (!api || (dispatch.enabled && !apiConfig)) {
    throw new Error("Agent dispatch requires an API connection");
  }

  const target = agentDispatchTarget(dispatch, host.irc);

  if (typeof target === "string") {
    throw new Error(target);
  }

  const ship = host.ship(target.registration.id);
  const primary = ship?.registrations[0];

  if (!ship || !primary) {
    throw new Error("Agent dispatch registration unavailable");
  }

  const client = primary.client;
  const enrolled = target.registration.fleetPolicy?.agentAccounts ?? [];
  const log = host.log.child({ agentDispatch: dispatch.fleet });

  const ledger = new DispatchLedger(
    join(host.dataDirectory, "agent-dispatch.sqlite"),
  );

  const requestConfig = dispatch.assignmentRequests;
  const offersEnabled = dispatch.enabled && dispatch.readyOffers !== false;

  const messenger = new IrcDispatchMessenger(
    client,
    target.channel,
    host.allowed,
    log,
    ship.audit?.recordLine.bind(ship.audit),
  );

  let assignmentRequests: IrcAssignmentRequests | undefined;
  let work: AssignedWork | undefined;
  let assignmentMode: AssignmentMode;

  if (!dispatch.enabled || requestConfig === null) {
    assignmentMode = { kind: "off" };
  } else if (requestConfig === undefined) {
    assignmentMode = { kind: "legacy" };
  } else {
    assignmentRequests = new IrcAssignmentRequests(
      client,
      requestConfig.shipChannels,
      host.allowed,
      messenger,
    );
    work = new AssignedWork({
      api,
      ledger,
      requests: assignmentRequests,
      log,
      reminderMs: requestConfig.reminderSeconds * 1000,
      captainIntervalMs: 5 * 60 * 1000,
      offersEnabled,
      sameAccount: (a, b) => client.fold(a) === client.fold(b),
      escalate: (input) =>
        host.allowed() &&
        client.inChannel(target.channel) &&
        queueEscalation({
          ...input,
          botKey: primary.key,
          channel: target.channel,
          account: primary.account,
        }),
    });
    primary.assignmentEscalation.channel = target.channel;
    primary.assignmentEscalation.active = (cycle) =>
      ledger.activeAssignmentEscalation(cycle);
    assignmentMode = { kind: "requests", work };
  }

  const replyDispatch =
    assignmentRequests && requestConfig?.commentReplyWake
      ? new ReplyDispatch(
          join(host.dataDirectory, "agent-dispatch-replies.sqlite"),
          api,
          assignmentRequests,
          (a, b) => client.fold(a) === client.fold(b),
          log,
        )
      : undefined;

  const dispatcher = new AgentDispatcher({
    settings: {
      fleet: dispatch.fleet,
      pollIntervalMs: dispatch.pollIntervalSeconds * 1000,
      answerTimeoutMs: dispatch.answerTimeoutSeconds * 1000,
      decisionOutcomeDms: dispatch.decisionOutcomeDms ?? false,
      offersEnabled,
      ...(dispatch.readyOfferParentId && {
        readyOfferParentId: dispatch.readyOfferParentId.toLowerCase(),
      }),
      recheckIdentity: api.usesEnrolledIdentity,
      retryLadderMs: dispatch.retryLadderSeconds.map(
        (seconds) => seconds * 1000,
      ),
      ...(dispatch.humanDirectedCaptains && {
        humanDirectedCaptains: dispatch.humanDirectedCaptains,
      }),
      captainAccount: (name) => dispatch.captainAccounts[name] ?? name,
      enrolled: (account) =>
        enrolled.some((entry) => client.fold(entry) === client.fold(account)),
      sameAccount: (a, b) => client.fold(a) === client.fold(b),
    },
    api,
    ...(decisionApi && api !== decisionApi && { decisionApi }),
    assignmentMode,
    ...(replyDispatch && { replyDispatch }),
    messenger,
    ledger,
    log,
  });

  const listener: NonNullable<IrcShip["dispatchListener"]> = (
    message,
    caseFold,
  ): boolean | void => {
    if (message.tags.has(assignmentCapacityTag)) {
      assignmentRequests?.receive(message);

      return;
    }

    if (work && message.command === "PRIVMSG") {
      const input = assignmentControl(message.params[1] ?? "");

      if (input) {
        const account = caseFold(message.tags.get("account") ?? "");
        const channel = caseFold(message.params[0] ?? "");

        const captain = Object.entries(requestConfig?.shipChannels ?? {}).some(
          ([name, home]) =>
            caseFold(name) === account && caseFold(home) === channel,
        );

        const command = channel === caseFold(target.channel);

        const operator =
          command &&
          account !== caseFold(primary.account) &&
          !enrolled.some((name) => caseFold(name) === account) &&
          target.registration.fleetPolicy?.humanAccounts.some(
            (name) => caseFold(name) === account,
          );

        const admiral = command && account === caseFold(primary.account);

        if (input.blocker === null && (operator || admiral || captain)) {
          if (operator) {
            work.control({ ...input, human: true });
          }

          return true;
        }

        if (input.blocker !== null && captain) {
          work.control({ ...input, account });

          return true;
        }
      }
    }

    if (!offersEnabled) {
      return;
    }

    const answer = ircDispatchAnswer(
      message,
      target.channel,
      Date.now(),
      caseFold,
    );

    if (answer) {
      void dispatcher.answer(answer).catch(() => {
        log.warn("Agent dispatch answer failed");
      });
    }

    return;
  };

  if (assignmentRequests || offersEnabled) {
    ship.dispatchListener = listener;
  }

  return {
    key: `${primary.key}:agent-dispatch`,
    log,
    run: (signal) => dispatcher.run(signal),
    close() {
      delete primary.assignmentEscalation.active;

      if (ship.dispatchListener === listener) {
        ship.dispatchListener = undefined;
      }

      replyDispatch?.close();
      ledger.close();
    },
  };
}
