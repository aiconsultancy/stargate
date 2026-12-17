import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import {
  type FleetCompletion,
  type FleetOrigin,
  type FleetTarget,
  fleetCompletionSchema,
  fleetOriginSchema,
  sourceSchema,
} from "./protocol";

/** Read-only dispatch lineage summary for operator Session Flow correlation. */
export type FleetDispatchRecord = {
  dispatchID: string;
  ownerSessionID: string;
  origin: FleetOrigin;
  target: FleetTarget;
  sourceReference: string;
  senderAccount: string;
  targetBotKey: string | null;
  targetEvent: string | null;
  targetAccount: string | null;
  targetInput: string | null;
  outcome: FleetCompletion["outcome"] | null;
  receivedAt: number | null;
};

type RawDispatchRow = {
  dispatchID: string;
  ownerSessionID: string;
  origin: string;
  target: string;
  sourceReference: string;
  senderAccount: string;
  targetBotKey: string | null;
  targetEvent: string | null;
  targetAccount: string | null;
  targetInput: string | null;
  completion: string | null;
  sourceValue: string | null;
};

export function readRecentDispatches(
  db: Database,
  limit = 200,
): FleetDispatchRecord[] {
  const capped = Math.max(1, Math.min(limit, 500));

  return db
    .query<RawDispatchRow, [number]>(
      `SELECT r.dispatchID,r.ownerSessionID,r.origin,r.target,
        r.sourceReference,r.senderAccount,r.targetBotKey,r.targetEvent,
        r.targetAccount,r.targetInput,r.completion,s.value AS sourceValue
      FROM fleet_results r
      LEFT JOIN fleet_sources s ON s.reference=r.sourceReference
      ORDER BY r.rowid DESC LIMIT ?`,
    )
    .all(capped)
    .flatMap((row) => {
      try {
        const origin = Schema.decodeUnknownSync(fleetOriginSchema)(
          JSON.parse(row.origin),
        );

        const target = JSON.parse(row.target) as FleetTarget;

        const completion = row.completion
          ? Schema.decodeUnknownSync(fleetCompletionSchema)(
              JSON.parse(row.completion),
            )
          : null;

        const source = row.sourceValue
          ? Schema.decodeUnknownSync(sourceSchema)(JSON.parse(row.sourceValue))
          : null;

        const parsedTime = source ? Date.parse(source.receivedAt) : Number.NaN;

        return [
          {
            dispatchID: row.dispatchID,
            ownerSessionID: row.ownerSessionID,
            origin,
            target,
            sourceReference: row.sourceReference,
            senderAccount: row.senderAccount,
            targetBotKey: row.targetBotKey,
            targetEvent: row.targetEvent,
            targetAccount: row.targetAccount,
            targetInput: row.targetInput,
            outcome: completion?.outcome ?? null,
            receivedAt: Number.isFinite(parsedTime) ? parsedTime : null,
          },
        ];
      } catch {
        return [];
      }
    });
}
