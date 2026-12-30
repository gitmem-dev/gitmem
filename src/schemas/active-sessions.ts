/**
 * Zod schemas for active-sessions.json registry
 *
 * Validates data read from disk — defensive parsing of potentially corrupted JSON.
 */

import { z } from "zod";
import { AgentIdentitySchema, ProjectSchema, UUIDSchema } from "./common.js";

export const ActiveSessionEntrySchema = z.object({
  session_id: UUIDSchema,
  agent: AgentIdentitySchema,
  started_at: z.string(),
  hostname: z.string(),
  pid: z.number().int().nonnegative(),
  project: ProjectSchema.default("default"),
  // GIT-128: optional so registries written by older servers still parse.
  client_pid: z.number().int().positive().optional(),
});

export const ActiveSessionsRegistrySchema = z.object({
  sessions: z.array(ActiveSessionEntrySchema),
});
