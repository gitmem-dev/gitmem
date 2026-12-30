/**
 * Common Zod schemas shared across tools
 */

import { z } from "zod";

/**
 * Project namespace.
 *
 * No default here: every tool uses this as `.optional()`, and zod 4 fills in a
 * default even inside an optional field. A call without a project would then
 * look like one that asked for "default" and skip the configured project.
 */
export const ProjectSchema = z.string();
export type Project = string;

/**
 * Agent identity enum
 */
const LEGACY_AGENT_MAP: Record<string, string> = {
  "CLI": "cli",
  "DAC": "desktop",
  "CODA-1": "autonomous",
  "Brain_Local": "local",
  "Brain_Cloud": "cloud",
};

const VALID_AGENTS = new Set([
  "cli", "desktop", "autonomous", "local", "cloud", "Unknown",
  "CLI", "DAC", "CODA-1", "Brain_Local", "Brain_Cloud",
]);

export const AgentIdentitySchema = z.string()
  .refine((val) => VALID_AGENTS.has(val), { message: "Invalid agent identity" })
  .transform((val) => (LEGACY_AGENT_MAP[val] || val) as AgentIdentity);
export type AgentIdentity = "cli" | "desktop" | "autonomous" | "local" | "cloud" | "Unknown";

/**
 * Learning type enum (scar, win, pattern)
 */
export const LearningTypeSchema = z.enum(["scar", "win", "pattern", "anti_pattern"]);
export type LearningType = z.infer<typeof LearningTypeSchema>;

/**
 * Scar severity enum
 */
export const ScarSeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type ScarSeverity = z.infer<typeof ScarSeveritySchema>;

/**
 * Close type enum
 */
export const CloseTypeSchema = z.enum(["standard", "quick", "autonomous", "retroactive"]);
export type CloseType = z.infer<typeof CloseTypeSchema>;

/**
 * Reference type for scar usage
 */
export const ReferenceTypeSchema = z.enum([
  "explicit",
  "implicit",
  "acknowledged",
  "refuted",
  "none",
]);
export type ReferenceType = z.infer<typeof ReferenceTypeSchema>;

/**
 * ISO timestamp string (validates format)
 */
export const ISOTimestampSchema = z.string().refine(
  (val) => {
    const date = new Date(val);
    return !isNaN(date.getTime());
  },
  { message: "Invalid ISO timestamp" }
);

/**
 * UUID string format.
 *
 * `guid`, not `uuid`: zod 4's `uuid` also checks the version and variant bits,
 * and would refuse ids that zod 3 accepted and stores already hold.
 */
export const UUIDSchema = z.guid();

/**
 * Non-empty string (trims and checks length)
 */
export const NonEmptyStringSchema = z.string().min(1, "String cannot be empty");

/**
 * Positive integer
 */
export const PositiveIntSchema = z.number().int().positive();

/**
 * Non-negative integer
 */
export const NonNegativeIntSchema = z.number().int().nonnegative();

/**
 * Session ID: UUID or 8-char hex short-ID (no path traversal).
 * Shared by session_close, recall and confirm_scars (GIT-143).
 */
export const SessionIdSchema = z.string().min(1, "session_id is required").refine(
  (val) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val) || /^[0-9a-f]{8}$/i.test(val),
  { message: "session_id must be a UUID or 8-char hex short-ID" }
);

/**
 * GIT-103: a client's id for one chat. It names a marker file (see
 * hooks/scripts/hook-state.sh), so it takes only what that script accepts.
 */
export const ChatIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/, "chat_id takes letters, digits, '.', '_' and '-', at most 128");
