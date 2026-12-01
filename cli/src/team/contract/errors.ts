// Vendored from knowns-team packages/contract/src/errors.ts at commit b25466c (contract 0.9.0).
// Do not edit. Run `bun scripts/sync-team-contract.ts` from cli/ to update it.
import { z } from "zod";
import { type StatusAuthorityResult, statusAuthorityRuleSchema } from "./authority.ts";

/** Codes the contract defines. The envelope keeps `code` open so servers can add more. */
export const ERROR_CODES = {
  statusAuthority: "status_authority_violation",
  sequenceOutOfOrder: "sequence_out_of_order",
  versionConflict: "version_conflict",
  issueNotFound: "issue_not_found",
  validation: "validation_failed",
} as const;

/** Every error response from the API has this shape. `field` names the offending input, if any. */
export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    field: z.string().optional(),
    /** Set only on a status authority rejection: which rule was broken. */
    rule: statusAuthorityRuleSchema.optional(),
    /**
     * Set on the rejection of a link push: the sequence it consumed. A redelivery of that sequence
     * gets this same body again (see `pushResponseSchema`).
     */
    sequence: z.number().int().min(1).optional(),
  }),
});
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

/** The rejection for a forbidden agent status change; always names the rule (FR-15, FR-16). */
export const statusAuthorityErrorSchema = z.object({
  error: z.object({
    code: z.literal(ERROR_CODES.statusAuthority),
    message: z.string(),
    rule: statusAuthorityRuleSchema,
    /** Set when the rejected change was a link push: the sequence it consumed. */
    sequence: z.number().int().min(1).optional(),
  }),
});
export type StatusAuthorityError = z.infer<typeof statusAuthorityErrorSchema>;

/** Builds the rejection envelope from a failed `checkStatusTransition`. */
export function statusAuthorityError(
  result: Extract<StatusAuthorityResult, { ok: false }>,
): StatusAuthorityError {
  return {
    error: { code: ERROR_CODES.statusAuthority, message: result.message, rule: result.rule },
  };
}

/**
 * A push arrived with a gap or ahead of order (NFR-2): `receivedSequence` is not
 * `expectedSequence`. Nothing was applied. A sequence below `expectedSequence` is a duplicate and
 * is answered with the original `PushResponse`, not with this error.
 */
export const sequenceOutOfOrderErrorSchema = z.object({
  error: z.object({
    code: z.literal(ERROR_CODES.sequenceOutOfOrder),
    message: z.string(),
    expectedSequence: z.number().int().min(1),
    receivedSequence: z.number().int().min(1),
  }),
});
export type SequenceOutOfOrderError = z.infer<typeof sequenceOutOfOrderErrorSchema>;

/**
 * An issue mutation carried `expectedVersion` (body field or `If-Match` header) and the issue is
 * at another version: nothing was applied. `currentVersion` is where the issue is now, so the
 * caller can re-read, merge and retry.
 */
export const versionConflictErrorSchema = z.object({
  error: z.object({
    code: z.literal(ERROR_CODES.versionConflict),
    message: z.string(),
    currentVersion: z.number().int().min(1),
  }),
});
export type VersionConflictError = z.infer<typeof versionConflictErrorSchema>;
