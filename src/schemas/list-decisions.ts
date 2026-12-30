/**
 * Zod schema for list_decisions tool parameters
 */

import { z } from "zod";
import { PositiveIntSchema, NonNegativeIntSchema, ProjectSchema } from "./common.js";

const DaySchema = z
  .string()
  .refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.startsWith(v), {
    message: "must be a date like 2026-12-31",
  });

export const ListDecisionsParamsSchema = z.object({
  id: z.string().min(1).optional(),
  project: ProjectSchema.optional(),
  query: z.string().min(1).optional(),
  since: DaySchema.optional(),
  until: DaySchema.optional(),
  include_retired: z.boolean().optional(),
  limit: PositiveIntSchema.max(100).optional(),
  offset: NonNegativeIntSchema.optional(),
});

export type ListDecisionsParams = z.infer<typeof ListDecisionsParamsSchema>;
