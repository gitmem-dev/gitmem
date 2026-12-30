/**
 * Zod schema for compaction_suggestions tool parameters
 */

import { z } from "zod";
import { PositiveIntSchema, ProjectSchema } from "./common.js";

export const CompactionSuggestionsParamsSchema = z.object({
  project: ProjectSchema.optional(),
  kind: z.enum(["learnings", "decisions"]).optional(),
  limit: PositiveIntSchema.max(50).optional(),
});

export type CompactionSuggestionsParams = z.infer<typeof CompactionSuggestionsParamsSchema>;
