/**
 * Zod schemas for retire_record and reopen_record tool parameters
 */

import { z } from "zod";

export const RetireRecordParamsSchema = z
  .object({
    id: z.string().min(1, "id is required"),
    replaced_by: z.string().min(1).optional(),
    evidence: z.string().max(2000).optional(),
  })
  .refine((p) => Boolean(p.replaced_by) !== Boolean(p.evidence?.trim()), {
    message:
      "Give exactly one: replaced_by (the ID of the record that replaces it), or evidence (a commit, a PR, or the reason it no longer applies)",
  });

export const ReopenRecordParamsSchema = z.object({
  id: z.string().min(1, "id is required"),
});

export type RetireRecordParams = z.infer<typeof RetireRecordParamsSchema>;
export type ReopenRecordParams = z.infer<typeof ReopenRecordParamsSchema>;
