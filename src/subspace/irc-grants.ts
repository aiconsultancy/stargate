import { Schema } from "effect";
import { managedOfficer } from "../config/settings-schema";
import type { IrcConfig } from "../config";
import type { SubspaceOfficer } from "./files";
import { readAll, socketRequest } from "./bridge";

const id = Schema.String.check(Schema.isUUID());

const identity = Schema.decodeUnknownSync(
  Schema.Struct({
    kind: Schema.Literal("agent"),
    userId: id,
    agentName: Schema.String,
    agentRank: Schema.Literals(["captain", "rearAdmiral"]),
    fleetId: id,
    shipId: Schema.NullOr(id),
    ship: Schema.NullOr(Schema.String),
  }),
);

const grants = Schema.decodeUnknownSync(
  Schema.Struct({
    nonce: id,
    fleetId: id,
    officerId: id,
    shipId: Schema.NullOr(id),
    server: Schema.Struct({
      host: Schema.String,
      port: Schema.Int,
      tls: Schema.Boolean,
    }),
    accounts: Schema.Array(
      Schema.Struct({
        account: Schema.String.check(
          Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/u),
        ),
        subjectId: id,
        authority: Schema.Literals(["human", "agent"]),
        role: Schema.Literals([
          "admiral",
          "fleetAdmin",
          "captain",
          "rearAdmiral",
        ]),
      }),
    ),
  }),
);

async function get(
  socket: string,
  path: string,
  signal: AbortSignal,
): Promise<unknown> {
  const reply = await socketRequest(
    socket,
    "GET",
    path,
    { accept: "application/json" },
    undefined,
    signal,
  ).catch(() => null);

  if (
    !reply ||
    reply.status >= 500 ||
    reply.status === 429 ||
    reply.status === 408
  ) {
    reply?.body.destroy();

    return;
  }

  if (reply.status !== 200) {
    reply.body.destroy();
    throw new Error("Cannot verify managed IRC grants");
  }

  return JSON.parse((await readAll(reply.body, 1024 * 1024)).toString("utf8"));
}

/** Only an officer's signing socket can supply this registration's roster. */
export function ircGrantReader(
  config: Pick<IrcConfig, "account" | "server" | "fleetPolicy">,
  officer: SubspaceOfficer,
) {
  const { socketPath: socket, rank } = officer;
  const own = config.account.toLowerCase();

  if (!socket || !managedOfficer(config, [officer])) {
    throw new Error("Managed IRC requires a matching signing officer");
  }

  let binding: string | undefined;
  const subjects = new Map<string, string>();

  return async (caller: AbortSignal) => {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
    const me = await get(socket, "/api/v1/me", signal);

    if (me === undefined) {
      return;
    }

    const actor = identity(me);

    const placement = JSON.stringify([
      actor.userId,
      actor.fleetId,
      actor.shipId,
    ]);

    if (
      actor.agentName !== officer.name ||
      actor.agentRank !== rank ||
      actor.ship !== (officer.ship ?? null) ||
      (rank === "captain") !== Boolean(actor.shipId) ||
      (binding !== undefined && binding !== placement)
    ) {
      throw new Error("Managed IRC officer assignment changed");
    }

    const nonce = crypto.randomUUID();

    const response = await get(
      socket,
      `/api/v1/fleets/${actor.fleetId}/irc-grants?nonce=${nonce}`,
      signal,
    );

    if (response === undefined) {
      return;
    }

    const roster = grants(response);
    signal.throwIfAborted();

    if (
      roster.nonce !== nonce ||
      roster.fleetId !== actor.fleetId ||
      roster.officerId !== actor.userId ||
      roster.shipId !== actor.shipId ||
      roster.server.host.toLowerCase() !== config.server.host.toLowerCase() ||
      roster.server.port !== config.server.port ||
      roster.server.tls !== config.server.tls
    ) {
      throw new Error("Unexpected managed IRC grant scope");
    }

    const names = new Map<string, string>();
    const people = new Set<string>();
    const humanAccounts: string[] = [];
    const agentAccounts: string[] = [];
    let matched = false;

    for (const grant of roster.accounts) {
      const account = grant.account.toLowerCase();
      const subject = JSON.stringify([grant.subjectId, grant.authority]);
      const agent = grant.role === "captain" || grant.role === "rearAdmiral";

      if (
        agent !== (grant.authority === "agent") ||
        names.has(account) ||
        people.has(grant.subjectId) ||
        (subjects.has(account) && subjects.get(account) !== subject)
      ) {
        throw new Error("Ambiguous managed IRC identity");
      }

      names.set(account, subject);
      people.add(grant.subjectId);

      if (account === own) {
        matched = grant.subjectId === actor.userId && grant.role === rank;
      }

      (agent ? agentAccounts : humanAccounts).push(account);
    }

    if (!matched) {
      throw new Error("Managed IRC officer is absent");
    }

    binding = placement;

    for (const [name, subject] of names) {
      subjects.set(name, subject);
    }

    return { humanAccounts, agentAccounts };
  };
}
