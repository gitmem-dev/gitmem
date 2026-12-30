/**
 * Zod schemas for retire_record and reopen_record tool parameters
 */

import { z } from "zod";

/** Most records one call retires. */
export const MAX_IDS = 50;

export const RetireRecordParamsSchema = z
  .object({
    id: z.string().min(1).optional(),
    /** Several at once, for one reason. All of them are retired, or none. */
    ids: z.array(z.string().min(1)).min(1).max(MAX_IDS).optional(),
    replaced_by: z.string().min(1).optional(),
    evidence: z.string().max(2000).optional(),
  })
  .refine((p) => Boolean(p.id) !== Boolean(p.ids), {
    message: "Give exactly one: id, or ids for several records retired for the same reason",
  })
  .refine((p) => Boolean(p.replaced_by) !== Boolean(p.evidence?.trim()), {
    message:
      "Give exactly one: replaced_by (the ID of the record that replaces it), or evidence (a commit, a PR, or the reason it no longer applies)",
  });

export const ReopenRecordParamsSchema = z
  .object({
    id: z.string().min(1).optional(),
    batch: z.string().min(1).optional(),
  })
  .refine((p) => Boolean(p.id) !== Boolean(p.batch), {
    message: "Give exactly one: id, or batch (the batch ID retire_record printed)",
  });

export type RetireRecordParams = z.infer<typeof RetireRecordParamsSchema>;
export type ReopenRecordParams = z.infer<typeof ReopenRecordParamsSchema>;
