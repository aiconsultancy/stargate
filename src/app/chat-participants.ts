import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { Logger } from "pino";
import type { AgentBackend } from "../backends/backend";
import type { createBackend } from "../backends/factory";
import type { BotConfig, TeamsConfig } from "../config";
import type { DrainControl } from "../automation/maintenance/maintenance-drain";
import { Gateway, slackTransport } from "../gateway/gateway";
import type { GatewayTransport, TransportDelivery } from "../gateway/ports";
import type { Identity } from "../gateway/routing";
import type { Store } from "../gateway/store";
import {
  participantDelivery,
  participantRegistration,
} from "../transports/slack/participants";
import { TeamsRegistration } from "../transports/teams/registration";
import { teamsParticipantRegistration } from "../transports/teams/teams";
import { ownedBackend, release } from "./runtime-resource";

function participantInstructions(issueIntake: boolean) {
  return [
    "Discuss questions and feedback in this conversation. Treat suggestions and requests to start work as input for review. Only operators can direct, assign or start work. A named approver can use the decision's approval controls.",
    issueIntake
      ? "If the participant explicitly asks to file an issue, use the issue review intake tool. Explain that it needs review before assignment or work. Confirm submission only after the tool confirms it."
      : "Issue review intake is unavailable here.",
  ].join("\n");
}

function restrictedGateway(input: {
  settings: BotConfig | TeamsConfig;
  identity: Identity;
  store: Store;
  backend: AgentBackend;
  delivery: TransportDelivery;
  transport: GatewayTransport;
  log: Logger;
  issueIntake: boolean;
  drain: DrainControl | undefined;
}) {
  const drain = input.drain;

  return new Gateway(
    input.settings,
    input.identity,
    input.store,
    input.backend,
    input.delivery,
    input.log,
    undefined,
    undefined,
    {
      ...input.transport,
      instructions: () => participantInstructions(input.issueIntake),
    },
    undefined,
    undefined,
    undefined,
    // Participate in the admission hold without requiring a crew notice relay.
    drain && {
      held: () => drain.held(),
      tick: () => {
        drain.tick();
      },
    },
  );
}

function openTeamsConversation(input: {
  teams: TeamsConfig;
  store: Store;
  log: Logger;
  dataDirectory: string;
  backend: () => Promise<AgentBackend>;
  participant?: TeamsRegistration;
  auditDecision?: (
    reference: string,
    outcome: "approved" | "changes requested",
  ) => void;
}) {
  const { teams, store, log, dataDirectory } = input;

  return Effect.gen(function* () {
    yield* Effect.promise(() =>
      mkdir(dataDirectory, { recursive: true, mode: 0o700 }),
    );

    const resource = yield* Effect.acquireRelease(
      Effect.promise(async () => ownedBackend(await input.backend())),
      (opened) => release(log, "Teams backend", opened.close),
    );

    const registration = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new TeamsRegistration(
            teams,
            join(dataDirectory, "teams.sqlite"),
            store,
            resource.backend,
            (message) => {
              log.warn(message);
            },
            {
              // A participant registration shares the operator's logger.
              info: (fields, message) => {
                log.info({ ...fields, registration: teams.id }, message);
              },
              ...(input.participant && { participant: input.participant }),
              ...(input.auditDecision && {
                auditDecision: input.auditDecision,
              }),
            },
          ),
      ),
      (opened) => release(log, "Teams transport", () => opened.close()),
    );

    return { registration, backend: resource.backend };
  });
}

export function openTeamsGateways(input: {
  teams: TeamsConfig;
  store: Store;
  log: Logger;
  dataDirectory: string;
  backend: (config: TeamsConfig, directory: string) => Promise<AgentBackend>;
  participantBackend: typeof createBackend;
  auditDecision?:
    | ((reference: string, outcome: "approved" | "changes requested") => void)
    | undefined;
  notice: (
    backend: AgentBackend,
    scope: string,
  ) => (session: string, signal: AbortSignal) => Promise<void>;
  drain: DrainControl | undefined;
}) {
  const { teams, store, log, dataDirectory } = input;
  const identity = { team: teams.tenantId, user: teams.botClientId };

  return Effect.gen(function* () {
    const participant = teamsParticipantRegistration(teams);

    let restricted:
      | { registration: TeamsRegistration; gateway: Gateway }
      | undefined;

    if (participant) {
      const participantDirectory = join(dataDirectory, "participants");

      const opened = yield* openTeamsConversation({
        teams: participant,
        store,
        log,
        dataDirectory: participantDirectory,
        backend: () =>
          input.participantBackend(participant.backend, {
            dataDirectory: participantDirectory,
            log,
            participant: true,
          }),
      });

      restricted = {
        registration: opened.registration,
        gateway: restrictedGateway({
          settings: participant,
          identity,
          store,
          backend: opened.backend,
          delivery: participantDelivery(opened.registration.delivery),
          transport: opened.registration.transport,
          issueIntake: teams.participants?.issueIntake === true,
          log,
          drain: input.drain,
        }),
      };
    }

    const { registration, backend } = yield* openTeamsConversation({
      teams,
      store,
      log,
      dataDirectory,
      backend: () => input.backend(teams, dataDirectory),
      ...(input.auditDecision && { auditDecision: input.auditDecision }),
      ...(restricted && { participant: restricted.registration }),
    });

    const gateway = new Gateway(
      teams,
      identity,
      store,
      backend,
      registration.delivery,
      log,
      undefined,
      undefined,
      registration.transport,
      undefined,
      undefined,
      input.notice(
        backend,
        teams.backend.type === "opencode" ? teams.backend.url : teams.id,
      ),
      input.drain,
    );

    return { registration, gateway, backend, restricted: restricted?.gateway };
  });
}

export function openSlackParticipant(input: {
  bot: BotConfig;
  identity: Identity;
  store: Store;
  slack: TransportDelivery;
  botLog: Logger;
  dataDirectory: string;
  createBackend: typeof createBackend;
  drain: DrainControl | undefined;
}) {
  const { bot, identity, store, slack, botLog } = input;
  const participant = participantRegistration(bot);

  if (!participant) {
    return Effect.succeed(undefined);
  }

  return Effect.acquireRelease(
    Effect.promise(async () => {
      const dataDirectory = join(input.dataDirectory, "participants");
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 });

      const backend = ownedBackend(
        await input.createBackend(participant.backend, {
          dataDirectory,
          log: botLog,
          participant: true,
        }),
      );

      const gateway = restrictedGateway({
        settings: participant,
        identity,
        store,
        backend: backend.backend,
        delivery: participantDelivery(slack),
        transport: slackTransport(participant, identity),
        issueIntake: bot.participants?.issueIntake === true,
        log: botLog,
        drain: input.drain,
      });

      return { gateway, close: backend.close };
    }),
    ({ close }) => release(botLog, "Participant backend", close),
  ).pipe(Effect.map(({ gateway }) => gateway));
}
