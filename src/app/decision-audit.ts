import { backendFingerprint } from "../shared/registration";
import type { IrcShip } from "../transports/irc/ship";

type IrcAudit = NonNullable<IrcShip["audit"]>;

type Session = { backend: { type: string; sessionID?: string | undefined } };

type AuditBinding = {
  ship: {
    routingConfig: Session;
    audit: Pick<IrcAudit, "recordDecision"> | undefined;
  };
};

type Receipt = Parameters<IrcAudit["recordDecision"]>;

const startupLimit = 256;

export function sharesOpenCodePin(registration: Session, irc: Session) {
  return (
    registration.backend.type === "opencode" &&
    irc.backend.type === "opencode" &&
    registration.backend.sessionID !== undefined &&
    registration.backend.sessionID === irc.backend.sessionID &&
    backendFingerprint(registration) === backendFingerprint(irc)
  );
}

/** Slack can accept a response before the IRC registrations are ready. */
export class FleetDecisionAudit {
  private ships: ReadonlyMap<string, AuditBinding> | undefined;
  private readonly pending: { session: Session; receipt: Receipt }[] = [];

  public constructor(
    private readonly open: () => boolean,
    private readonly overflow: () => void,
  ) {}

  public attach(ships: ReadonlyMap<string, AuditBinding>) {
    this.ships = ships;

    for (const { session, receipt } of this.pending.splice(0)) {
      this.record(session, receipt);
    }
  }

  public for(transport: Receipt[0], session: Session) {
    return (reference: Receipt[1], outcome: Receipt[2]) => {
      this.record(session, [transport, reference, outcome]);
    };
  }

  private record(session: Session, receipt: Receipt) {
    if (!this.open()) {
      return;
    }

    if (!this.ships) {
      if (this.pending.length < startupLimit) {
        this.pending.push({ session, receipt });
      } else {
        this.overflow();
      }

      return;
    }

    const matches = [...this.ships.values()].filter(
      ({ ship }) =>
        ship.audit && sharesOpenCodePin(session, ship.routingConfig),
    );

    if (matches.length === 1) {
      matches[0]?.ship.audit?.recordDecision(...receipt);
    }
  }
}
