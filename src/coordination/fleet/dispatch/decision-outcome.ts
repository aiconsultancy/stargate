import { Schema } from "effect";

const revision = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }),
);

export const decisionOutcomeSchema = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  identifier: Schema.String.check(
    Schema.isPattern(/^D-[0-9]{5,19}-[A-Z][A-Z0-9]{1,4}$/u),
  ),
  recordedByUserId: Schema.String.check(Schema.isUUID()),
  status: Schema.Literals(["accepted", "rejected"]),
  version: Schema.optional(revision),
  hasAnswerNotes: Schema.optional(Schema.Boolean),
  proposalRecordedByUserId: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isUUID())),
  ),
  designDocument: Schema.optional(
    Schema.NullOr(
      Schema.String.check(
        Schema.isPattern(/^[A-Z][A-Z0-9]{1,9}-DOC-[1-9][0-9]{0,9}$/u),
      ),
    ),
  ),
  designRevision: Schema.optional(Schema.NullOr(revision)),
});

export type DecisionOutcome = typeof decisionOutcomeSchema.Type;
