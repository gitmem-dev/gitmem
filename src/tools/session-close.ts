/**
 * session_close Tool
 *
 * Persist session with compliance validation.
 * Validates that required fields are present based on close type.
 *
 * Performance target: <3000ms
 */

import { randomUUID as uuidv4 } from "crypto";
import { detectAgent } from "../services/agent-detection.js";
import * as supabase from "../services/supabase-client.js";
import { embed, isEmbeddingAvailable } from "../services/embedding.js";
import { hasSupabase, hasProInsights, getTableName } from "../services/tier.js";
import { getStorage } from "../services/storage.js";
import { filterToStoreSessionColumns } from "../services/session-columns.js";
import { storeHasTable } from "../services/store-columns.js";
import { clearCurrentSession, resolveCurrentSession, getSurfacedScars, getConfirmations, getReflections, getObservations, getChildren, getThreads, getSessionActivity, isRecallCalled } from "../services/session-state.js";
import { normalizeThreads, mergeThreadStates, migrateStringThread, saveThreadsFile, loadThreadsFile } from "../services/thread-manager.js"; // 
import { deduplicateThreadList } from "../services/thread-dedup.js";
import { syncThreadsToSupabase, loadOpenThreadEmbeddings } from "../services/thread-supabase.js";
import type { ThreadSyncResult } from "../services/thread-supabase.js";
import { resolveThreadScope } from "../services/thread-scope.js";
import { configuredProject } from "../services/project.js";
import type { Project } from "../types/index.js";
import {
  validateSessionClose,
  buildCloseCompliance,
} from "../services/compliance-validator.js";
import { normalizeReflectionKeys } from "../constants/closing-questions.js";
import {
  Timer,
  recordMetrics,
  buildPerformanceData,
  updateRelevanceData,
} from "../services/metrics.js";
import { wrapDisplay, truncate, productLine, boldText, dimText, STATUS, ANSI } from "../services/display-protocol.js";
import { queryScarUsageByDateRange, enrichScarUsageTitles, formatBlindspotSnippet } from "../services/analytics.js";
import { recordScarUsageBatch } from "./record-scar-usage-batch.js";
import { writeResult, notStored } from "../services/write-result.js";
import { getEffectTracker } from "../services/effect-tracker.js";
import { saveTranscript } from "./save-transcript.js";
import { processTranscript } from "../services/transcript-chunker.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { getGitmemPath, getGitmemDir, getSessionPath, getSessionDir } from "../services/gitmem-dir.js";
import { unregisterSession, findSessionByHostPid, findSessionById, listActiveSessions } from "../services/active-sessions.js";
import { loadSuggestions, saveSuggestions, detectSuggestedThreads, loadRecentSessionEmbeddings } from "../services/thread-suggestions.js";
import { writeAgentBriefing } from "../services/agent-briefing.js";
import type {
  SessionCloseParams,
  SessionCloseResult,
  CloseCompliance,
  SurfacedScar,
  ScarConfirmation,
  ScarUsageEntry,
  ThreadObject,
} from "../types/index.js";

/**
 * Normalize scars_applied to string[].
 * Handles both string (prose answer from agents) and string[] (schema-correct array).
 * When agents write Q6 as prose, splits on common delimiters.
 */
function normalizeScarsApplied(scarsApplied: string | string[] | undefined | null): string[] {
  if (!scarsApplied) return [];
  if (Array.isArray(scarsApplied)) return scarsApplied;
  const trimmed = scarsApplied.trim();
  if (!trimmed) return [];
  const parts = trimmed.split(/(?:\.\s+|\;\s*|\s+—\s+)/).filter(p => p.trim().length > 0);
  return parts.length > 0 ? parts : [trimmed];
}

/**
 * Which surfaced memories were applied this session, and how relevant each
 * confirmed one was rated (GIT-109).
 *
 * APPLYING confirmations from confirm_scars are authoritative. Q6
 * scars_applied is free text — usually titles — so an entry only counts when it
 * names a surfaced scar by UUID or by exact (case-insensitive) title; it used to
 * be compared to UUIDs verbatim and so almost never matched.
 */
export function buildRelevanceInput(
  confirmations: ScarConfirmation[],
  surfaced: SurfacedScar[],
  scarsApplied: string[]
): { appliedIds: string[]; relevanceById: Record<string, string> } {
  const applied = new Set(confirmations.filter((c) => c.decision === "APPLYING").map((c) => c.scar_id));
  for (const entry of scarsApplied) {
    const key = entry.trim().toLowerCase();
    if (!key) continue;
    const match = surfaced.find((s) => s.scar_id.toLowerCase() === key || s.scar_title.trim().toLowerCase() === key);
    if (match) applied.add(match.scar_id);
  }
  const relevanceById: Record<string, string> = {};
  for (const c of confirmations) if (c.relevance) relevanceById[c.scar_id] = c.relevance;
  return { appliedIds: [...applied], relevanceById };
}

/**
 * Count scars applied from closing_reflection.scars_applied.
 */
function countScarsApplied(scarsApplied: string | string[] | undefined | null): number {
  return normalizeScarsApplied(scarsApplied).length;
}

/**
 * Find transcript file path: explicit param or auto-detect from Claude Code projects dir
 */
function findTranscriptPath(explicitPath?: string): string | null {
  if (explicitPath) {
    if (fs.existsSync(explicitPath)) {
      console.error(`[session_close] Using explicit transcript path: ${explicitPath}`);
      return explicitPath;
    }
    console.warn(`[session_close] Explicit transcript path does not exist: ${explicitPath}`);
  }
  const homeDir = os.homedir();
  const projectsDir = path.join(homeDir, ".claude", "projects");
  const cwd = process.cwd();
  const projectDirName = path.basename(cwd);
  const found = findMostRecentTranscript(projectsDir, projectDirName, cwd);
  if (found) {
    console.error(`[session_close] Auto-detected transcript: ${found}`);
  } else {
    console.error(`[session_close] No transcript file found in ${projectsDir}`);
  }
  return found;
}

/**
 * Find the most recently modified transcript file in Claude Code projects directory
 * Search by recency, not by filename matching (supports post-compaction)
 * @internal exported for tests
 */
export function findMostRecentTranscript(projectsDir: string, cwdBasename: string, cwdFull: string): string | null {
  // Claude Code names project dirs by replacing everything but letters and digits
  // in the full CWD path with -
  // e.g., /Users/dev/my-project -> -Users-dev-my-project
  //       C:\Users\dev\my.app  -> C--Users-dev-my-app (GIT-136)
  const claudeCodeDirName = cwdFull.replace(/[^a-zA-Z0-9]/g, "-");

  // A Set: for most paths the first two are the same folder.
  const possibleDirs = new Set([
    path.join(projectsDir, claudeCodeDirName),  // Primary: full path with dashes
    path.join(projectsDir, cwdFull.replace(/\//g, "-")), // Only the slashes replaced, as looked for before
    path.join(projectsDir, "-workspace"),
    path.join(projectsDir, "workspace"),
    path.join(projectsDir, cwdBasename),         // Legacy fallback
  ]);

  let allTranscripts: Array<{ path: string; mtime: Date }> = [];

  for (const dir of possibleDirs) {
    if (!fs.existsSync(dir)) continue;

    try {
      const files = fs.readdirSync(dir)
        .filter(f => f.endsWith(".jsonl"))
        .map(f => {
          const fullPath = path.join(dir, f);
          const stats = fs.statSync(fullPath);
          return { path: fullPath, mtime: stats.mtime };
        });

      allTranscripts.push(...files);
    } catch (error) {
      // Ignore read errors for individual directories
      continue;
    }
  }

  if (allTranscripts.length === 0) return null;

  // Sort by modification time, most recent first
  allTranscripts.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());

  // Only consider files modified in the last 5 minutes (active session)
  const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);
  const recentTranscripts = allTranscripts.filter(t => t.mtime.getTime() > fiveMinutesAgo);

  if (recentTranscripts.length === 0) {
    console.warn("[session_close] No recently modified transcripts found (last 5 min)");
    return allTranscripts[0].path; // Fallback to most recent overall
  }

  return recentTranscripts[0].path;
}

/**
 * Extract Claude Code session ID from transcript JSONL content
 * Provides traceability between GitMem sessions and IDE sessions
 */
function extractClaudeSessionId(transcriptContent: string, filePath: string): string | null {
  try {
    // Try to parse first line of JSONL
    const firstLine = transcriptContent.split('\n')[0];
    if (!firstLine) return null;

    const firstMessage = JSON.parse(firstLine);

    // Check for session_id in message metadata
    if (firstMessage.session_id) {
      return firstMessage.session_id;
    }

    // Fallback: extract from filename (format: {session-id}.jsonl)
    const filename = path.basename(filePath, '.jsonl');
    // Validate it looks like a UUID
    if (filename.match(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)) {
      return filename;
    }

    return null;
  } catch (error) {
    // If parsing fails, try filename extraction
    const filename = path.basename(filePath, '.jsonl');
    if (filename.match(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)) {
      return filename;
    }
    return null;
  }
}

/**
 * GIT-137: a payload at the shared root that is not an answer to anything:
 *   - the blank form `init` wrote up to 1.12.0 (no session_id, every answer
 *     empty, null timestamps that fail validation), or
 *   - one naming a session that is no longer live, when this call brings its
 *     own reflection and so needs nothing from the file.
 * Unreadable files are not stale: the caller reports those.
 */
function isStaleRootPayload(file: string, params: SessionCloseParams): boolean {
  let payload: Partial<SessionCloseParams>;
  try {
    payload = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return false;
  }
  if (!payload || typeof payload !== "object") return false;
  if (!payload.session_id) {
    const answers = Object.values(payload.closing_reflection ?? {});
    return answers.length > 0 && answers.every((a) => a === "" || (Array.isArray(a) && a.length === 0));
  }
  if (!params.closing_reflection || !params.session_id || sessionIdsMatch(payload.session_id, params.session_id)) return false;
  try {
    return !listActiveSessions().some((s) => sessionIdsMatch(s.session_id, payload.session_id!));
  } catch {
    return false; // registry unreadable: keep the ownership rule
  }
}

/**
 * Free tier session_close — persist locally, skip compliance/transcripts/embedding
 */
async function sessionCloseFree(
  params: SessionCloseParams,
  timer: Timer
): Promise<SessionCloseResult> {
  const storage = getStorage();
  const env = detectAgent();
  const agentIdentity = env.agent;
  const sessionId = params.session_id || uuidv4();

  // Build minimal close compliance
  const learningsCount = params.learnings_created?.length || 0;
  const closeCompliance: CloseCompliance = {
    close_type: params.close_type,
    agent: agentIdentity,
    checklist_displayed: true,
    questions_answered_by_agent: !!params.closing_reflection,
    human_asked_for_corrections: !!params.human_corrections || params.human_corrections === "",
    learnings_stored: learningsCount,
    scars_applied: countScarsApplied(params.closing_reflection?.scars_applied),
  };

  try {
    // Load existing session if available
    const existingSession = await storage.get<Record<string, unknown>>("sessions", sessionId);
    // GIT-122: same rule as the Pro path — no silent second close.
    if (existingSession?.close_compliance && !params.reclose) {
      return refuseClose(params, sessionId,
        `Session ${sessionId.slice(0, 8)} is already closed. Nothing was written. ` +
          `To replace its close, call again with reclose: true.`, timer);
    }

    const sessionData: Record<string, unknown> = {
      ...(existingSession || { project: configuredProject().project }),
      id: sessionId,
      close_compliance: closeCompliance,
    };

    if (params.closing_reflection) {
      const reflection: Record<string, unknown> = { ...params.closing_reflection };
      if (params.human_corrections) {
        reflection.human_additions = params.human_corrections;
      }
      sessionData.closing_reflection = reflection;
    }

    if (params.decisions && params.decisions.length > 0) {
      sessionData.decisions = params.decisions.map((d) => d.title);
    }

    // : Normalize threads for free tier too
    const freeSessionThreads = getThreads();
    if (params.open_threads && params.open_threads.length > 0) {
      const normalized = normalizeThreads(params.open_threads, params.session_id);
      const merged = freeSessionThreads.length > 0
        ? deduplicateThreadList(mergeThreadStates(normalized, freeSessionThreads))
        : deduplicateThreadList(normalized);
      sessionData.open_threads = merged;
    } else if (freeSessionThreads.length > 0) {
      sessionData.open_threads = freeSessionThreads;
    }

    if (params.project_state) {
      const projectStateText = `PROJECT STATE: ${params.project_state}`;
      const existing = (sessionData.open_threads || []) as ThreadObject[];
      const filtered = existing.filter((t) => {
        const text = typeof t === "string" ? t : t.text;
        return !text.startsWith("PROJECT STATE:");
      });
      sessionData.open_threads = [migrateStringThread(projectStateText, params.session_id), ...filtered];
    }

    // Persist session locally
    await storage.upsert("sessions", sessionData);

    // Record scar usage locally if provided
    if (params.scars_to_record && params.scars_to_record.length > 0) {
      for (const scar of params.scars_to_record) {
        await storage.upsert("scar_usage", {
          id: uuidv4(),
          scar_id: scar.scar_identifier,
          session_id: sessionId,
          agent: agentIdentity,
          surfaced_at: scar.surfaced_at,
          reference_type: scar.reference_type,
          reference_context: scar.reference_context,
          created_at: new Date().toISOString(),
        });
      }
    }

    // Generate agent-briefing.md for PMEM bridge
    const decisionsCount = params.decisions?.length || 0;
    await writeAgentBriefing(learningsCount, decisionsCount);

    // Clear session state
    clearCurrentSession();

    // GIT-21: Clean up session files (registry, per-session dir, legacy file)
    cleanupSessionFiles(sessionId);

    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("session_close", latencyMs, 1);
    const display = formatCloseDisplay(sessionId, closeCompliance, params, learningsCount, true);

    return {
      ...writeResult(false),
      session_id: sessionId,
      close_compliance: closeCompliance,
      performance: perfData,
      display,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    clearCurrentSession();
    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("session_close", latencyMs, 0);
    const errorDisplay = formatCloseDisplay(sessionId, closeCompliance, params, learningsCount, false, [`Failed to persist session: ${errorMessage}`], undefined, undefined, false);

    return {
      ...notStored(),
      session_id: sessionId,
      close_compliance: closeCompliance,
      validation_errors: [`Failed to persist session: ${errorMessage}`],
      performance: perfData,
      display: errorDisplay,
    };
  }
}

/**
 * Build a pre-formatted display string for consistent CLI output.
 * Agents echo this string directly instead of formatting ad-hoc.
 */
interface TranscriptStatus {
  saved: boolean;
  path?: string;
  size_kb?: number;
  error?: string;
  patch_warning?: string;
}

function formatCloseDisplay(
  sessionId: string,
  compliance: CloseCompliance,
  params: SessionCloseParams,
  learningsCount: number,
  success: boolean,
  errors?: string[],
  transcriptStatus?: TranscriptStatus,
  blindspotSnippet?: string | null,
  /** GIT-102: whether the session content itself landed; defaults to `success`. */
  sessionStored: boolean = success,
): string {
  const lines: string[] = [];

  // Header: branded product line. GIT-117: the session saved but some threads
  // did not — PARTIAL, not FAILED (the session is there) and not COMPLETE.
  const status = success ? STATUS.complete : sessionStored ? STATUS.partial : STATUS.failed;
  lines.push(productLine("close", status));

  // Stats line: compact one-liner with key counts
  const stats: string[] = [];
  const scarsApplied = params.scars_to_record?.filter(s => s.reference_type !== "none").length || 0;
  if (scarsApplied > 0) stats.push(`${scarsApplied} scars applied`);
  if (learningsCount > 0) stats.push(`${learningsCount} learnings`);
  if (params.decisions?.length) stats.push(`${params.decisions.length} decision${params.decisions.length > 1 ? "s" : ""}`);
  const threads = params.open_threads || [];
  const openCount = threads.filter(t => typeof t === "string" || t.status === "open").length;
  if (openCount > 0) stats.push(`${openCount} threads`);
  if (stats.length > 0) {
    lines.push(stats.join(" · "));
  }
  lines.push(dimText(`${sessionId} · ${compliance.agent} · ${compliance.close_type}`));

  // Errors — only on failure
  if (!success && errors?.length) {
    lines.push("");
    for (const e of errors) lines.push(`  ${STATUS.miss} ${e}`);
  }

  // Reflection highlights FIRST — the most interesting part
  if (params.closing_reflection) {
    const r = params.closing_reflection;
    if (r.what_worked || r.do_differently) {
      lines.push("");
      if (r.what_worked) {
        lines.push(`${STATUS.pass} ${truncate(r.what_worked, 72)}`);
      }
      if (r.do_differently) {
        lines.push(`${ANSI.yellow}>${ANSI.reset} ${truncate(r.do_differently, 72)}`);
      }
    }
  }

  // Decisions — title only, one line each
  if (params.decisions?.length) {
    lines.push("");
    for (const d of params.decisions) {
      lines.push(`  ${dimText("d")} ${truncate(d.title, 68)}`);
    }
  }

  // Scars applied — show titles with status indicator
  if (scarsApplied > 0) {
    lines.push("");
    for (const s of params.scars_to_record!.filter(s => s.reference_type !== "none")) {
      const indicator = s.reference_type === "refuted" ? `${ANSI.yellow}!${ANSI.reset}` : STATUS.pass;
      lines.push(`  ${indicator} ${truncate(s.reference_context || s.scar_identifier || "", 70)}`);
    }
  }

  // Pro: blindspot section
  if (blindspotSnippet) {
    lines.push("");
    lines.push(blindspotSnippet);
  }

  // Transcript — only on failure
  if (transcriptStatus && !transcriptStatus.saved) {
    lines.push("");
    lines.push(`${STATUS.fail} transcript: ${transcriptStatus.error || "Unknown error"}`);
  }

  // Write health — only on failure
  const warnings = formatWriteWarnings(getEffectTracker().getHealthReport(), sessionStored);
  if (warnings.length > 0) {
    lines.push("");
    for (const w of warnings) lines.push(`${STATUS.warn} ${w}`);
  }

  return wrapDisplay(lines.join("\n"));
}

/** GIT-102: what each tracked write path is, in words. */
const SUBSYSTEM_NAMES: Record<string, string> = {
  triple_write: "knowledge graph (triples)",
  embedding: "session embedding",
  scar_usage: "scar usage records",
  transcript: "transcript upload",
  metrics: "query metrics",
  relevance_update: "relevance feedback",
  variant_generation: "scar variants",
  cache_set: "local cache",
};

/**
 * GIT-102: one self-describing line per failing write subsystem.
 *
 * The close used to print "WARN 3 write failures" and nothing else: not which
 * writes, not why, and — the question every reader actually has — not whether
 * the session itself was saved. Each line now names the subsystem, the cause
 * (its most recent error), and states whether the session content was stored.
 * That last clause is mandatory on every line, so no WARN can be read as
 * "the close failed" when it didn't, or as harmless when it wasn't.
 */
export function formatWriteWarnings(
  report: ReturnType<ReturnType<typeof getEffectTracker>["getHealthReport"]>,
  sessionStored: boolean
): string[] {
  const where = hasSupabase() ? "" : " (local)";
  const stored = sessionStored ? `session content stored OK${where}` : "session content NOT stored";
  const lines: string[] = [];
  for (const [path, s] of Object.entries(report.byPath)) {
    if (s.failed === 0) continue;
    const name = SUBSYSTEM_NAMES[path] ?? path;
    const cause = s.lastFailure?.error
      ? truncate(s.lastFailure.error.replace(/\s+/g, " ").trim(), 160)
      : "no error message recorded";
    lines.push(`${name}: ${s.failed} of ${s.attempted} write${s.attempted > 1 ? "s" : ""} failed — ${cause} · ${stored}`);
  }
  return lines;
}

/**
 * Store a session's embedding (PATCH, not upsert — the row already exists).
 * GIT-119: 0 rows = not saved; throwing lets the effect tracker record it.
 */
export async function saveSessionEmbedding(sessionId: string, embeddingJson: string): Promise<void> {
  const patched = await supabase.directPatch(getTableName("sessions"), { id: sessionId }, { embedding: embeddingJson });
  if (patched.count === 0) throw new Error(`session ${sessionId.slice(0, 8)}: embedding PATCH updated no row`);
}

/**
 * GIT-21: Clean up all session files for a closed session.
 * Unregisters from registry, deletes per-session directory, and removes legacy file.
 */
function cleanupSessionFiles(sessionId: string): void {
  // 1. Unregister from active-sessions registry
  try {
    unregisterSession(sessionId);
  } catch (error) {
    console.warn("[session_close] Failed to unregister session:", error);
  }

  // 2. Delete per-session directory (sanitized via getSessionDir to prevent traversal)
  try {
    const sessionDir = getSessionDir(sessionId);
    if (fs.existsSync(sessionDir)) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
      console.error(`[session_close] Cleaned up session directory: ${sessionDir}`);
    }
  } catch (error) {
    console.warn("[session_close] Failed to clean up session directory:", error);
  }

  // Legacy active-session.json cleanup removed — file is no longer written
}

// UUID and short-ID format validation for session_id
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID_REGEX = /^[0-9a-f]{8}$/i;

function isValidSessionId(id: string): boolean {
  return UUID_REGEX.test(id) || SHORT_ID_REGEX.test(id);
}

/**
 * GIT-122: does the id that was written match the id the caller asked for?
 * The short form (8 hex) names the session whose full id starts with it.
 */
function sessionIdsMatch(requested: string, resolved: string): boolean {
  const a = requested.toLowerCase();
  const b = resolved.toLowerCase();
  return a === b || (SHORT_ID_REGEX.test(a) && b.startsWith(a)) || (SHORT_ID_REGEX.test(b) && a.startsWith(b));
}

/** GIT-122: a close that is refused before anything is written. */
function refuseClose(
  params: SessionCloseParams,
  sessionId: string,
  error: string,
  timer: Timer,
): SessionCloseResult {
  console.error(`[session_close] REFUSED: ${error}`);
  return {
    ...notStored(),
    session_id: sessionId,
    close_compliance: {
      close_type: params.close_type,
      agent: "Unknown",
      checklist_displayed: false,
      questions_answered_by_agent: false,
      human_asked_for_corrections: false,
      learnings_stored: 0,
      scars_applied: 0,
    },
    validation_errors: [error],
    performance: buildPerformanceData("session_close", timer.stop(), 0),
  };
}

/**
 * Build the session data record from params and existing session state.
 * Handles retroactive vs normal mode, reflection, decisions, threads,
 * observations, children, linear_issue, and title updates.
 */
function buildSessionRecord(
  params: SessionCloseParams,
  existingSession: Record<string, unknown> | null,
  isRetroactive: boolean,
  agentIdentity: string,
  closeCompliance: CloseCompliance,
  sessionId: string,
): Record<string, unknown> {
  let sessionData: Record<string, unknown>;

  if (isRetroactive) {
    const now = new Date().toISOString();
    sessionData = {
      id: sessionId,
      agent: agentIdentity,
      project: configuredProject().project,
      session_title: "Retroactive Session",
      session_date: now,
      created_at: now,
      close_compliance: closeCompliance,
    };
  } else {
    // Remove embedding from existing to avoid re-embedding unchanged text
    const { embedding: _embedding, ...existingWithoutEmbedding } = existingSession!;
    sessionData = {
      ...existingWithoutEmbedding,
      close_compliance: closeCompliance,
    };
  }

  // Add closing reflection if provided
  if (params.closing_reflection) {
    const reflection: Record<string, unknown> = { ...params.closing_reflection };
    if (params.human_corrections) {
      reflection.human_additions = params.human_corrections;
    }
    sessionData.closing_reflection = reflection;

    // Distill Q8+Q9 into rapport_summary for cross-agent surfacing
    const q8 = params.closing_reflection.collaborative_dynamic;
    const q9 = params.closing_reflection.rapport_notes;
    if (q8 || q9) {
      const parts = [q8, q9].filter(Boolean);
      sessionData.rapport_summary = parts.join(" | ");
    }
  }

  // Add decisions if provided
  if (params.decisions && params.decisions.length > 0) {
    sessionData.decisions = params.decisions.map((d) => d.title);
  }

  // : Normalize and merge open threads
  const sessionThreads = getThreads();
  if (params.open_threads && params.open_threads.length > 0) {
    const normalized = normalizeThreads(params.open_threads, params.session_id);
    const merged = sessionThreads.length > 0
      ? deduplicateThreadList(mergeThreadStates(normalized, sessionThreads))
      : deduplicateThreadList(normalized);
    sessionData.open_threads = merged;
  } else if (sessionThreads.length > 0) {
    sessionData.open_threads = sessionThreads;
  }

  // If project_state provided, prepend it to open_threads as a ThreadObject
  if (params.project_state) {
    const projectStateText = `PROJECT STATE: ${params.project_state}`;
    const existing = (sessionData.open_threads || []) as ThreadObject[];
    const filtered = existing.filter(t => {
      const text = typeof t === "string" ? t : t.text;
      return !text.startsWith("PROJECT STATE:");
    });
    sessionData.open_threads = [migrateStringThread(projectStateText, params.session_id), ...filtered];
  }

  // v2 Phase 2: Persist observations and children from multi-agent work
  const observations = getObservations();
  if (observations.length > 0) {
    sessionData.task_observations = observations;
  }
  const sessionChildren = getChildren();
  if (sessionChildren.length > 0) {
    sessionData.children = sessionChildren;
  }

  // Add linear issue if provided
  if (params.linear_issue) {
    sessionData.linear_issue = params.linear_issue;
  }

  // Update session title if we have meaningful content
  if (params.closing_reflection?.what_worked || params.decisions?.length) {
    const titleParts: string[] = [];
    if (params.linear_issue) {
      titleParts.push(params.linear_issue);
    }
    if (params.decisions?.length) {
      titleParts.push(params.decisions[0].title);
    } else if (params.closing_reflection?.what_worked) {
      titleParts.push(params.closing_reflection.what_worked.slice(0, 50));
    }
    if (
      titleParts.length > 0 &&
      (sessionData.session_title === "Interactive Session" ||
       sessionData.session_title === "Retroactive Session")
    ) {
      sessionData.session_title = titleParts.join(" - ");
    }
  }

  return sessionData;
}

/**
 * Capture and save the conversation transcript for a session.
 * Returns transcript status and optionally the Claude Code session ID.
 */
async function captureSessionTranscript(
  sessionId: string,
  params: SessionCloseParams,
  existingSession: Record<string, unknown> | null,
  isRetroactive: boolean,
): Promise<{ status?: TranscriptStatus; claudeSessionId?: string }> {
  try {
    let transcriptFilePath: string | null = null;

    // Option 1: Explicit transcript path provided
    if (params.transcript_path) {
      if (fs.existsSync(params.transcript_path)) {
        transcriptFilePath = params.transcript_path;
        console.error(`[session_close] Using explicit transcript path: ${transcriptFilePath}`);
      } else {
        console.warn(`[session_close] Explicit transcript path does not exist: ${params.transcript_path}`);
      }
    }

    // Option 2: Auto-detect by searching for most recent transcript
    if (!transcriptFilePath) {
      const homeDir = os.homedir();
      const projectsDir = path.join(homeDir, ".claude", "projects");
      const cwd = process.cwd();
      const projectDirName = path.basename(cwd);
      transcriptFilePath = findMostRecentTranscript(projectsDir, projectDirName, cwd);
      if (transcriptFilePath) {
        console.error(`[session_close] Auto-detected transcript: ${transcriptFilePath}`);
      } else {
        console.error(`[session_close] No transcript file found in ${projectsDir}`);
      }
    }

    if (!transcriptFilePath) return {};

    const transcriptContent = fs.readFileSync(transcriptFilePath, "utf-8");

    // Extract Claude Code session ID for traceability (sync, fast)
    const claudeSessionId = extractClaudeSessionId(transcriptContent, transcriptFilePath) || undefined;
    if (claudeSessionId) {
      console.error(`[session_close] Extracted Claude session ID: ${claudeSessionId}`);
    }

    // Deterministic transcript save — await to guarantee persistence
    const transcriptProject = isRetroactive ? configuredProject().project : (existingSession?.project as string | undefined);
    const saveResult = await saveTranscript({
      session_id: sessionId,
      transcript: transcriptContent,
      format: "json",
      project: transcriptProject,
    });

    if (saveResult.success && saveResult.transcript_path) {
      const status: TranscriptStatus = {
        saved: true,
        path: saveResult.transcript_path,
        size_kb: saveResult.size_kb,
        patch_warning: saveResult.patch_warning,
      };
      console.error(`[session_close] Transcript saved: ${saveResult.transcript_path} (${saveResult.size_kb}KB)`);

      // Process transcript for semantic search (fire-and-forget — chunking is expensive)
      processTranscript(sessionId, transcriptContent, transcriptProject)
        .then(result => {
          if (result.success) {
            console.error(`[session_close] Transcript chunking completed: ${result.chunksCreated} chunks created`);
          } else {
            console.warn(`[session_close] Transcript chunking failed: ${result.error}`);
          }
        }).catch(err => {
          console.error("[session_close] Transcript chunking error:", err);
        });

      return { status, claudeSessionId };
    } else {
      console.warn(`[session_close] Failed to save transcript: ${saveResult.error}`);
      return {
        status: { saved: false, error: saveResult.error || "Unknown save error" },
        claudeSessionId,
      };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[session_close] Exception during transcript capture:", msg);
    return {
      status: { saved: false, error: `Exception during transcript capture: ${msg}` },
    };
  }
}

/**
 * Map confirmation decisions to scar_usage reference_type.
 * APPLYING = explicit compliance, N_A = acknowledged but not applicable, REFUTED = overridden.
 */
function decisionToRefType(decision: string): "explicit" | "acknowledged" | "refuted" {
  switch (decision) {
    case "APPLYING": return "explicit";
    case "N_A": return "acknowledged";
    case "REFUTED": return "refuted";
    default: return "acknowledged";
  }
}

/**
 * What is kept with a usage record. compaction_suggestions reads the agent's own
 * words back from it: "already fixed in …" is how it learns a scar is out of date.
 */
function usageContext(title: string, outcome: string, evidence?: string): string {
  const said = evidence?.replace(/\s+/g, " ").trim();
  return `${title.slice(0, 60)} (${outcome})${said ? `: ${said.slice(0, 400)}` : ""}`;
}

/**
 * Auto-bridge Q6 answers (closing_reflection.scars_applied) to scar_usage records.
 * Uses three-pass matching:
 *   1. Structured confirmations from confirm_scars (preferred, includes variant_id)
 *   2. Q6 text matching for scars without confirmations (fallback)
 *   3. Unmatched surfaced scars recorded as "none"
 * Returns empty array if no surfaced scars available.
 */
function bridgeScarsToUsageRecords(
  normalizedScarsApplied: string[],
  sessionId: string,
  agentIdentity: string,
): ScarUsageEntry[] {
  try {
    // Load surfaced scars: prefer in-memory, fall back to per-session dir, then legacy file
    let surfacedScars: SurfacedScar[] = getSurfacedScars();

    if (surfacedScars.length === 0 && sessionId) {
      // GIT-21: Try per-session directory first
      try {
        const sessionFilePath = getSessionPath(sessionId, "session.json");
        if (fs.existsSync(sessionFilePath)) {
          const fileData = JSON.parse(fs.readFileSync(sessionFilePath, "utf-8"));
          if (fileData.surfaced_scars && Array.isArray(fileData.surfaced_scars)) {
            surfacedScars = fileData.surfaced_scars;
            console.error(`[session_close] Loaded ${surfacedScars.length} surfaced scars from per-session file`);
          }
        }
      } catch { /* per-session file read failed */ }
    }

    if (surfacedScars.length === 0) {
      console.error("[session_close] No surfaced scars available for auto-bridge");
      return [];
    }

    const autoBridgedScars: ScarUsageEntry[] = [];
    const matchedScarIds = new Set<string>();

    // Load structured confirmations from confirm_scars (start-of-task)
    const confirmations: ScarConfirmation[] = getConfirmations();
    const confirmationMap = new Map<string, ScarConfirmation>();
    for (const conf of confirmations) {
      confirmationMap.set(conf.scar_id, conf);
    }

    // Load end-of-session reflections from reflect_scars (end-of-task)
    // Reflections provide the most accurate execution_successful signal
    const reflections = getReflections();
    const reflectionMap = new Map<string, { outcome: string; evidence: string }>();
    for (const ref of reflections) {
      reflectionMap.set(ref.scar_id, { outcome: ref.outcome, evidence: ref.evidence });
    }

    // First pass: match surfaced scars against structured confirmations
    for (const scar of surfacedScars) {
      const confirmation = confirmationMap.get(scar.scar_id);
      if (confirmation) {
        matchedScarIds.add(scar.scar_id);

        // Prefer reflect_scars outcome over confirmation default
        // reflect_scars gives actual end-of-session evidence; confirm_scars is intent
        const reflection = reflectionMap.get(scar.scar_id);
        let executionSuccessful: boolean | undefined;
        let context: string;

        if (reflection) {
          // Reflection provides definitive signal
          executionSuccessful = reflection.outcome === "OBEYED" ? true : false;
          // "Did not apply" says more about the scar than "nothing went wrong".
          context = confirmation.decision === "N_A" && reflection.outcome === "OBEYED"
            ? usageContext(scar.scar_title, confirmation.decision, confirmation.evidence)
            : usageContext(scar.scar_title, reflection.outcome, reflection.evidence);
        } else {
          // Fall back to confirmation-based default
          // APPLYING/N_A = task proceeded normally (true), REFUTED = outcome unknown (null)
          executionSuccessful = confirmation.decision === "REFUTED" ? undefined : true;
          context = usageContext(scar.scar_title, confirmation.decision, confirmation.evidence);
        }

        autoBridgedScars.push({
          scar_identifier: scar.scar_id,
          session_id: sessionId,
          agent: agentIdentity,
          surfaced_at: scar.surfaced_at,
          reference_type: decisionToRefType(confirmation.decision),
          reference_context: context,
          execution_successful: executionSuccessful,
          variant_id: scar.variant_id,
        });
      }
    }

    // Second pass: fallback to Q6 text matching for scars without confirmations
    for (const scarApplied of normalizedScarsApplied) {
      const lowerApplied = scarApplied.toLowerCase();

      const match = surfacedScars.find((s) => {
        if (matchedScarIds.has(s.scar_id)) return false;
        return (
          s.scar_id === scarApplied ||
          s.scar_title.toLowerCase().includes(lowerApplied) ||
          lowerApplied.includes(s.scar_title.toLowerCase())
        );
      });

      if (match) {
        matchedScarIds.add(match.scar_id);
        autoBridgedScars.push({
          scar_identifier: match.scar_id,
          session_id: sessionId,
          agent: agentIdentity,
          surfaced_at: match.surfaced_at,
          reference_type: "acknowledged",
          reference_context: `${match.scar_title.slice(0, 60)} (Q6 match)`,
          execution_successful: true,
          variant_id: match.variant_id,
        });
      }
    }

    // For surfaced scars NOT matched by either method, record as "none"
    // execution_successful = false — scar was surfaced but ignored entirely
    for (const scar of surfacedScars) {
      if (!matchedScarIds.has(scar.scar_id)) {
        autoBridgedScars.push({
          scar_identifier: scar.scar_id,
          session_id: sessionId,
          agent: agentIdentity,
          surfaced_at: scar.surfaced_at,
          reference_type: "none",
          reference_context: `${scar.scar_title.slice(0, 60)} (not addressed)`,
          execution_successful: false,
          variant_id: scar.variant_id,
        });
      }
    }

    if (autoBridgedScars.length > 0) {
      console.error(`[session_close] Auto-bridged ${autoBridgedScars.length} scar usage records (${matchedScarIds.size} acknowledged, ${autoBridgedScars.length - matchedScarIds.size} unmentioned)`);
    }

    return autoBridgedScars;
  } catch (bridgeError) {
    console.error("[session_close] Auto-bridge failed (non-fatal):", bridgeError);
    return [];
  }
}

/**
 * Execute session_close tool
 */
export async function sessionClose(
  params: SessionCloseParams
): Promise<SessionCloseResult> {
  const timer = new Timer();
  const metricsId = uuidv4();

  // GIT-122: the id the caller asked for, before any merge or recovery can
  // touch params. An explicit id is either the session that gets closed or the
  // call is refused. Logged raw so the next occurrence is diagnosable.
  //
  // `gitmem_session_id` is the same id under a name a proxy will not claim: the
  // Claude remote-devices bridge strips a parameter called `session_id`, so the
  // 2026-10-04 close arrived with no id at all. If both are given and differ,
  // refuse.
  if (params.gitmem_session_id) {
    if (params.session_id && !sessionIdsMatch(params.session_id, params.gitmem_session_id)) {
      console.error(`[session_close] incoming session_id=${params.session_id} gitmem_session_id=${params.gitmem_session_id}`);
      return refuseClose(
        params,
        "",
        `session_id ${params.session_id} and gitmem_session_id ${params.gitmem_session_id} name different sessions. ` +
          `Pass one of them, or the same id in both. Nothing was written.`,
        timer,
      );
    }
    const { gitmem_session_id: alias, ...rest } = params;
    params = { ...rest, session_id: params.session_id || alias };
  }
  const requestedId: string | undefined = params.session_id || undefined;
  console.error(`[session_close] incoming session_id=${requestedId ?? "(none)"}`);

  // Validate session_id format before any DB calls
  if (params.session_id && !isValidSessionId(params.session_id)) {
    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("session_close", latencyMs, 0);
    return {
      ...notStored(),
      session_id: params.session_id,
      close_compliance: {
        close_type: params.close_type,
        agent: "Unknown",
        checklist_displayed: false,
        questions_answered_by_agent: false,
        human_asked_for_corrections: false,
        learnings_stored: 0,
        scars_applied: 0,
      },
      validation_errors: [
        `Invalid session_id format: "${params.session_id}". Expected UUID (e.g., '393adb34-a80c-4c3a-b71a-bc0053b7a7ea') or short form (e.g., '393adb34'). Run session_start first.`,
      ],
      performance: perfData,
    };
  }

  // GIT-21: Recover session_id from active-sessions registry (hostname+PID) or legacy file
  if (!params.session_id && params.close_type !== "retroactive") {
    // GIT-122 (GIT-103 rule 3): with no id and more than one live session on
    // this machine, "the current session" is a guess. Guessing closed the wrong
    // row on 2026-10-04. Refuse and name the candidates.
    try {
      const live = listActiveSessions();
      if (live.length > 1) {
        const ids = live.map((x) => x.session_id.slice(0, 8)).join(", ");
        return refuseClose(
          params,
          "",
          `No session_id provided and ${live.length} sessions are live on this machine (${ids}). ` +
            `Pass session_id explicitly so the close lands on the session you mean.`,
          timer,
        );
      }
    } catch (error) {
      console.warn("[session_close] Failed to list live sessions:", error);
    }

    // Try registry first (GIT-20 writes here).
    // GIT-51: resolveCurrentSession() also adopts a session orphaned by an MCP
    // restart, so close still finds the original session_id after a restart.
    try {
      const resolved = resolveCurrentSession();
      const mySession = resolved
        ? { session_id: resolved.sessionId }
        : findSessionByHostPid(os.hostname(), process.pid);
      if (mySession) {
        console.error(`[session_close] Recovered session_id from registry: ${mySession.session_id}`);
        params = { ...params, session_id: mySession.session_id };
      }
    } catch (error) {
      console.warn("[session_close] Failed to check session registry:", error);
    }

    // Legacy active-session.json fallback removed — registry is the source of truth
  }

  // GIT-89 AC#4: resolution can still come up empty — no session was ever
  // started, or its directory is gone. Fail here with something actionable
  // rather than letting an undefined id reach Supabase and surface as a
  // "session not found" that reads like data loss.
  if (!params.session_id && params.close_type !== "retroactive") {
    const latencyMs = timer.stop();
    return {
      ...notStored(),
      session_id: "",
      close_compliance: {
        close_type: params.close_type,
        agent: "Unknown",
        checklist_displayed: false,
        questions_answered_by_agent: false,
        human_asked_for_corrections: false,
        learnings_stored: 0,
        scars_applied: 0,
      },
      validation_errors: [
        "No session_id provided and no active session could be resolved from disk. " +
          "Run session_start first, or pass session_id explicitly.",
      ],
      performance: buildPerformanceData("session_close", latencyMs, 0),
    };
  }

  // 0a. File-based payload handoff: merge the closing payload with inline
  // params (inline params take precedence). This keeps the visible MCP tool
  // call small: just session_id + close_type.
  //
  // GIT-122: the payload lives in the closing session's own folder,
  // <gitmem>/sessions/<id>/closing-payload.json, and that wins when present.
  // The single file at the .gitmem root is shared by every session on the
  // machine, so one session's close used to merge and delete another's payload.
  // Instructions written by gitmem <= 1.12.0 name the root file, so it is
  // still read, under one rule: it must say whose it is.
  //   - it names this session (`session_id`)  -> used, however many sessions are live;
  //   - it names another session              -> refused (below), unless that session is no
  //                                              longer live and this call carries its own
  //                                              reflection: then the file is a leftover;
  //   - it names nobody                       -> used only while a single session
  //                                              is live, otherwise ignored.
  const legacyPayloadPath = getGitmemPath("closing-payload.json");
  const scopedPayloadPath = params.session_id
    ? path.join(getGitmemDir(), "sessions", params.session_id, "closing-payload.json")
    : null;
  let payloadPath = scopedPayloadPath ?? legacyPayloadPath;
  let legacyPayloadSkipped = false;
  if (scopedPayloadPath && !fs.existsSync(scopedPayloadPath) && fs.existsSync(legacyPayloadPath)) {
    // GIT-137: skip a root file that is nobody's answer, so it can neither
    // refuse this close nor add empty fields to it.
    if (!isStaleRootPayload(legacyPayloadPath, params)) payloadPath = legacyPayloadPath;
  }
  let payloadConsumed = false;
  let payloadReadError: string | null = null;
  // Whether the session row reached the durable store. Set only after the
  // upsert resolves, so every exit can say so: its WriteResult (GIT-101) and
  // the "session content stored OK / NOT stored" clause on each WARN (GIT-102).
  let sessionRowStored = false;
  try {
    if (fs.existsSync(payloadPath)) {
      const filePayload = JSON.parse(fs.readFileSync(payloadPath, "utf-8")) as Partial<SessionCloseParams>;
      // GIT-122: the payload must not carry another session's identity.
      if (filePayload.session_id && params.session_id && !sessionIdsMatch(filePayload.session_id, params.session_id)) {
        return refuseClose(
          params,
          params.session_id,
          `${path.resolve(payloadPath)} belongs to session ${filePayload.session_id.slice(0, 8)}, ` +
            `but this call closes ${params.session_id.slice(0, 8)}. Nothing was written. ` +
            `Move the payload into the right session's folder or remove it.`,
          timer,
        );
      }
      let ownerless = false;
      if (payloadPath === legacyPayloadPath && scopedPayloadPath && !filePayload.session_id) {
        let liveCount = 0;
        try { liveCount = listActiveSessions().length; } catch { /* registry unreadable: treat as unknown */ }
        ownerless = liveCount > 1;
        if (ownerless) {
          legacyPayloadSkipped = true;
          console.error(`[session_close] Ignoring ${legacyPayloadPath}: ${liveCount} sessions are live and it names no session_id`);
        } else {
          console.error(`[session_close] Using legacy ${legacyPayloadPath}; write payloads to ${scopedPayloadPath}`);
        }
      }
      if (!ownerless) {
        // File provides defaults; inline params override
        params = { ...filePayload, ...params };
        payloadConsumed = true;
        console.error(`[session_close] Loaded closing payload from ${payloadPath}`);
        // Payload file is cleaned up AFTER successful close (see end of function).
        // If the tool crashes, the payload survives for retry.
      }
    }
  } catch (error) {
    console.warn("[session_close] Failed to read closing-payload.json:", error);
    payloadReadError =
      `closing-payload.json at ${path.resolve(payloadPath)} could not be read: ` +
      `${error instanceof Error ? error.message : String(error)}. Fix or rewrite it, then call session_close again.`;
  }

  // GIT-99: a standard close with no reflection at all. The agent almost always
  // wrote the payload — to a root this server does not read (the hook and the
  // server resolved .gitmem differently). Validation would then report
  // "requires task_completion" / "requires closing_reflection with N answers",
  // which sends the agent to rewrite answers it already wrote. Name the path.
  if (params.close_type === "standard" && !payloadConsumed && !params.closing_reflection) {
    return {
      ...notStored(), // pre-write exit: nothing stored
      session_id: params.session_id || "",
      close_compliance: {
        close_type: "standard",
        agent: detectAgent().agent,
        checklist_displayed: false,
        questions_answered_by_agent: false,
        human_asked_for_corrections: false,
        learnings_stored: 0,
        scars_applied: 0,
      },
      validation_errors: [
        payloadReadError ??
          `closing-payload.json not found at ${path.resolve(legacyPayloadSkipped && scopedPayloadPath ? scopedPayloadPath : payloadPath)}. ` +
          `Write the closing payload to exactly that path (or pass closing_reflection inline), then call session_close again.` +
          (legacyPayloadSkipped
            ? ` A payload at ${path.resolve(legacyPayloadPath)} was ignored because several sessions are live and it has no \"session_id\" field naming this session; add \"session_id\": \"${params.session_id}\" to it, or write it to the path above.`
            : ""),
      ],
      performance: buildPerformanceData("session_close", timer.stop(), 0),
    };
  }

  // Sanitize scars_to_record: agents frequently write create_learning shape
  // ({title, description, severity}) instead of ScarUsageEntry shape
  // ({scar_identifier, reference_type, reference_context}).
  // Filter out entries missing required fields to prevent crashes in formatCloseDisplay.
  if (Array.isArray(params.scars_to_record) && params.scars_to_record.length > 0) {
    const valid: typeof params.scars_to_record = [];
    for (const entry of params.scars_to_record) {
      if (entry && typeof entry === "object" && typeof entry.scar_identifier === "string" && entry.scar_identifier.length > 0) {
        valid.push(entry);
      } else {
        // Try to salvage: if agent wrote {title, description} instead of {scar_identifier, reference_context}
        const raw = entry as unknown as Record<string, unknown>;
        if (raw && typeof raw.title === "string" && raw.title.length > 0) {
          valid.push({
            scar_identifier: raw.title as string,
            reference_type: (typeof raw.reference_type === "string" ? raw.reference_type : "acknowledged") as "explicit" | "implicit" | "acknowledged" | "refuted" | "none",
            reference_context: (typeof raw.description === "string" ? raw.description : "auto-coerced from payload") as string,
            surfaced_at: new Date().toISOString(),
          });
          console.error(`[session_close] Coerced malformed scar entry "${raw.title}" → scar_identifier`);
        } else {
          console.error(`[session_close] Dropped malformed scars_to_record entry: ${JSON.stringify(entry).slice(0, 100)}`);
        }
      }
    }
    params.scars_to_record = valid.length > 0 ? valid : undefined;
  }

  // Normalize closing_reflection field aliases (q1_broke → what_broke, etc.)
  // Agents frequently guess field names instead of using canonical keys from CLOSING_QUESTIONS.
  if (params.closing_reflection && typeof params.closing_reflection === "object") {
    params.closing_reflection = normalizeReflectionKeys(
      params.closing_reflection as unknown as Record<string, unknown>
    ) as unknown as typeof params.closing_reflection;
  }

  // Normalize task_completion: if agent passed a string, wrap it in the expected object shape
  if (params.task_completion && typeof params.task_completion === "string") {
    const now = new Date().toISOString();
    const fiveSecsAgo = new Date(Date.now() - 5000).toISOString();
    (params as unknown as Record<string, unknown>).task_completion = {
      questions_displayed_at: fiveSecsAgo,
      reflection_completed_at: fiveSecsAgo,
      human_asked_at: fiveSecsAgo,
      human_response_at: now,
      human_response: "auto-normalized from string payload",
    };
  }

  // Auto-generate task_completion when missing or has empty human response fields.
  // Agents write closing_reflection to the payload before asking the human, so
  // human_response_at and human_response are often empty. Rather than requiring
  // agents to edit the payload a second time, we fill these from human_corrections
  // (which the agent passes directly) and stamp the current time.
  if (params.close_type === "standard" && params.task_completion && typeof params.task_completion === "object") {
    const tc = params.task_completion as unknown as Record<string, string>;
    if (!tc.human_response || tc.human_response.trim() === "") {
      tc.human_response = params.human_corrections || "none";
      console.error("[session_close] Auto-filled task_completion.human_response from human_corrections");
    }
    if (!tc.human_response_at || tc.human_response_at.trim() === "") {
      tc.human_response_at = new Date().toISOString();
      console.error("[session_close] Auto-filled task_completion.human_response_at with current time");
    }
  }

  // Auto-generate task_completion entirely when payload has closing_reflection but no task_completion.
  // This is the common case: agent writes reflection to payload, asks human, calls session_close.
  if (params.close_type === "standard" && !params.task_completion && params.closing_reflection) {
    const now = new Date().toISOString();
    const fiveSecsAgo = new Date(Date.now() - 5000).toISOString();
    (params as unknown as Record<string, unknown>).task_completion = {
      questions_displayed_at: fiveSecsAgo,
      reflection_completed_at: fiveSecsAgo,
      human_asked_at: fiveSecsAgo,
      human_response_at: now,
      human_response: params.human_corrections || "none",
    };
    console.error("[session_close] Auto-generated task_completion from closing_reflection + human_corrections");
  }

  // Adaptive ceremony level based on session activity.
  // Three levels: micro (quick fix), standard (normal), full (long/heavy session).
  // t-f7c2fa01: If closing_reflection is already present, skip the mismatch gate.
  const hasReflection = params.closing_reflection &&
    Object.keys(params.closing_reflection).length > 0;
  const activity = getSessionActivity();

  // Compute recommended ceremony level
  let recommendedLevel: "micro" | "standard" | "full" = "standard";
  if (activity) {
    const isMinimal = activity.recall_count === 0 &&
                      activity.observation_count === 0 &&
                      activity.children_count === 0;

    if (activity.duration_min < 15 && isMinimal) {
      recommendedLevel = "micro";
    } else if (activity.duration_min >= 60 || activity.recall_count >= 3 ||
               activity.observation_count >= 3) {
      recommendedLevel = "full";
    }
  }

  if (activity && params.close_type && !hasReflection) {
    const isMinimal = activity.recall_count === 0 &&
                      activity.observation_count === 0 &&
                      activity.children_count === 0;

    // Suggest micro for short sessions requesting standard (soft nudge, not rejection)
    if (params.close_type === "standard" && recommendedLevel === "micro") {
      console.error(
        `[session_close] Hint: session qualifies for "quick" close ` +
        `(${Math.round(activity.duration_min)} min, no substantive activity). ` +
        `Proceeding with standard as requested.`
      );
    }

    // Hard gate: quick close requires session under 30 minutes
    if (params.close_type === "quick" && activity.duration_min >= 30) {
      return {
        ...notStored(),
        session_id: params.session_id || "",
        close_compliance: {
          close_type: "quick",
          agent: detectAgent().agent,
          checklist_displayed: false,
          questions_answered_by_agent: false,
          human_asked_for_corrections: false,
          learnings_stored: 0,
          scars_applied: 0,
        },
        validation_errors: [
          `Session has been active for ${Math.round(activity.duration_min)} minutes. ` +
          `Quick close requires sessions under 30 minutes. Use close_type: "standard".`,
        ],
        performance: buildPerformanceData("session_close", timer.stop(), 0),
      };
    }

    if (params.close_type === "quick" && recommendedLevel === "full") {
      // Warn but don't reject — agent chose quick on a substantive session under 30 min
      console.error(
        `[session_close] Warning: "quick" close on substantive session ` +
        `(${Math.round(activity.duration_min)} min, ${activity.recall_count} recalls, ` +
        `${activity.observation_count} observations). Consider "standard" close.`
      );
    }
  }

  // Hard gate: standard close requires at least one recall() call
  // Exemptions: quick (micro sessions), autonomous (CODA-1), hasReflection (agent already wrote full reflection)
  if (params.close_type === "standard" && !isRecallCalled() && !hasReflection) {
    return {
      ...notStored(),
      session_id: params.session_id || "",
      close_compliance: {
        close_type: "standard",
        agent: detectAgent().agent,
        checklist_displayed: false,
        questions_answered_by_agent: false,
        human_asked_for_corrections: false,
        learnings_stored: 0,
        scars_applied: 0,
      },
      validation_errors: [
        `No recall() was run this session. Standard close requires at least one recall. ` +
        `Run recall("session close ceremony") first, then retry session_close.`,
      ],
      performance: buildPerformanceData("session_close", timer.stop(), 0),
    };
  }

  // Free tier: simple local persistence, skip Supabase recovery and compliance
  if (!hasSupabase()) {
    const freeResult = await sessionCloseFree(params, timer);
    // GIT-137: as on Pro, a payload that has been used is removed. Left behind,
    // it names a closed session and the next close would be refused over it.
    if (freeResult.success && payloadConsumed) {
      try { fs.unlinkSync(payloadPath); } catch { /* already gone */ }
    }
    return freeResult;
  }

  // 0b. If still no session_id, fall back to Supabase query for unclosed session from today
  if (!params.session_id && params.close_type !== "retroactive") {
    const env = detectAgent();
    const agent = env.agent;
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD

    try {
      const sessions = await supabase.listRecords<{
        id: string;
        session_date: string;
        close_compliance: Record<string, unknown> | null;
      }>({
        table: getTableName("sessions_lite"),
        filters: { agent },
        limit: 10,
        orderBy: { column: "created_at", ascending: false },
      });

      // Find most recent unclosed session from today
      const unclosedToday = sessions.find(s =>
        !s.close_compliance &&
        s.session_date?.startsWith(today)
      );

      if (unclosedToday) {
        console.error(`[session_close] Found unclosed session from today: ${unclosedToday.id}`);
        params = { ...params, session_id: unclosedToday.id };
      } else {
        // No unclosed session found - STOP and require session_id
        const latencyMs = timer.stop();
        const perfData = buildPerformanceData("session_close", latencyMs, 0);
        return {
          ...notStored(),
          session_id: "",  // Empty string when no session found
          close_compliance: {
            close_type: params.close_type,
            agent,
            checklist_displayed: false,
            questions_answered_by_agent: false,
            human_asked_for_corrections: false,
            learnings_stored: 0,
            scars_applied: 0,
          },
          validation_errors: [
            "No session_id provided and no unclosed session found from today.",
            "Please call session_start first or provide the session_id from an earlier session_start.",
            `Sessions checked: ${sessions.length}, none unclosed from today (${today})`
          ],
          performance: perfData,
        };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const latencyMs = timer.stop();
      const perfData = buildPerformanceData("session_close", latencyMs, 0);
      return {
        ...notStored(),
        session_id: "",  // Empty string when search fails
        close_compliance: {
          close_type: params.close_type,
          agent,
          checklist_displayed: false,
          questions_answered_by_agent: false,
          human_asked_for_corrections: false,
          learnings_stored: 0,
          scars_applied: 0,
        },
        validation_errors: [
          `Failed to search for unclosed sessions: ${errorMessage}`,
          "Please provide session_id explicitly."
        ],
        performance: perfData,
      };
    }
  }

  // 1. Validate parameters
  const validation = validateSessionClose(params);

  if (!validation.valid) {
    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("session_close", latencyMs, 0);
    return {
      ...notStored(),
      session_id: params.session_id,
      close_compliance: {
        close_type: params.close_type,
        agent: "Unknown",
        checklist_displayed: false,
        questions_answered_by_agent: false,
        human_asked_for_corrections: false,
        learnings_stored: 0,
        scars_applied: 0,
      },
      validation_errors: validation.errors,
      performance: perfData,
    };
  }

  // 2. Get agent identity
  const env = detectAgent();
  const agentIdentity = env.agent;

  // 3. Build close compliance
  const learningsCount = params.learnings_created?.length || 0;
  const closeCompliance = buildCloseCompliance(
    params,
    agentIdentity,
    learningsCount
  );

  // Add ceremony duration if provided
  if (params.ceremony_duration_ms !== undefined) {
    closeCompliance.ceremony_duration_ms = params.ceremony_duration_ms;
  }

  // 4. Handle retroactive vs normal close modes
  const isRetroactive = params.close_type === "retroactive";
  let sessionId: string;
  let existingSession: Record<string, unknown> | null = null;

  if (isRetroactive) {
    // Retroactive mode: generate new session_id, create from scratch
    // Only used when explicitly requested (not auto-triggered)
    sessionId = uuidv4();
  } else {
    // Normal mode: require existing session
    sessionId = params.session_id;

    // Try Supabase first
    try {
      existingSession = await supabase.getRecord<Record<string, unknown>>(
        getTableName("sessions"),
        sessionId
      );
    } catch {
      // Supabase might not be configured (free tier) or session not found
    }

    // Fall back to local per-session file if Supabase didn't find it
    if (!existingSession) {
      try {
        const localSessionPath = getSessionPath(sessionId, "session.json");
        if (fs.existsSync(localSessionPath)) {
          const localData = JSON.parse(fs.readFileSync(localSessionPath, "utf-8"));
          existingSession = {
            id: sessionId,
            session_date: localData.started_at?.split("T")[0] || new Date().toISOString().split("T")[0],
            agent: localData.agent,
            project: localData.project,
            ...localData,
          };
          console.error(`[session_close] Session found in local file (not in Supabase)`);
        }
      } catch {
        // Local file read failed
      }
    }

    // Fall back to active-sessions registry as last resort
    if (!existingSession) {
      try {
        // GIT-86: look up by id — a process can hold one session per project,
        // so "this process's session" is not a single entry.
        const mySession = findSessionById(sessionId);
        if (mySession && mySession.hostname === os.hostname() && mySession.pid === process.pid) {
          existingSession = {
            id: sessionId,
            session_date: mySession.started_at?.split("T")[0] || new Date().toISOString().split("T")[0],
            agent: mySession.agent,
            project: mySession.project,
          };
          console.error(`[session_close] Session found in registry (not in Supabase or local file)`);
        }
      } catch {
        // Registry lookup failed
      }
    }

    if (!existingSession) {
      const latencyMs = timer.stop();
      const perfData = buildPerformanceData("session_close", latencyMs, 0);
      return {
        ...notStored(),
        session_id: sessionId,
        close_compliance: closeCompliance,
        validation_errors: [`Session ${sessionId} not found in Supabase, local files, or registry. Was session_start called?`],
        performance: perfData,
      };
    }

    // GIT-122: the invariant. Refuse, before thread sync or any write, if the
    // session about to be written is not the one that was asked for, or the row
    // found is some other row.
    if (requestedId && !sessionIdsMatch(requestedId, sessionId)) {
      return refuseClose(params, sessionId,
        `Requested session ${requestedId} but the close resolved to ${sessionId}. Nothing was written.`, timer);
    }
    const foundId = existingSession.id;
    if (typeof foundId === "string" && foundId !== sessionId) {
      return refuseClose(params, sessionId,
        `Session lookup for ${sessionId} returned the record of ${foundId}. Nothing was written.`, timer);
    }

    // GIT-122: a session that already has a close is not closed again by
    // accident. 2026-10-04 overwrote ed6b400e's close (scars_applied 3 → 6).
    // A close that only partly persisted (threads not synced) stays retryable.
    const priorClose = existingSession.close_compliance as Record<string, unknown> | null | undefined;
    if (priorClose && !priorClose.partial_persist && !params.reclose) {
      return refuseClose(params, sessionId,
        `Session ${sessionId.slice(0, 8)} is already closed. Nothing was written. ` +
          `To replace its close, call again with reclose: true.`, timer);
    }
  }

  // 5. Build session data (merge with existing or create from scratch)
  const sessionData = buildSessionRecord(
    params, existingSession, isRetroactive, agentIdentity, closeCompliance, sessionId
  );

  // GIT-69 item 3: sync threads and AWAIT the outcome.
  //
  // This was fire-and-forget with the error swallowed to a console line marked
  // "non-fatal", and the local prune below ran unconditionally right after. A
  // failed sync plus a successful prune drops resolved threads locally while
  // remote still holds them open — no error, green close. The purest instance
  // of scar cd345431 in the product: fire-and-forget hiding a failed write,
  // with a destructive local operation gated on its unexamined result.
  //
  // R3: the gate is tier-relative. On free tier the local file IS the SOT and
  // there is no sync to await — `skipped: true`, and the prune proceeds on
  // local persistence alone. Awaiting a sync that does not exist would
  // fail-close every free user's session close.
  // open_threads can still be raw here: orchestra_sessions.open_threads is a text[] whose
  // elements are JSON-encoded threads, and on a re-close with no new threads and no in-memory
  // thread state the stored strings flow through buildSessionRecord untouched. Casting them to
  // ThreadObject left thread.id undefined for every thread, and the sync threw on the undefined
  // filter value. normalizeThreads parses JSON strings and migrates plain-text ones.
  const closeThreads = normalizeThreads(
    (sessionData.open_threads || []) as (string | ThreadObject)[],
    sessionId,
  );
  let threadSync: ThreadSyncResult = {
    attempted: 0, synced: [], failed: [], skipped: true, all_synced: true,
    dedup_coverage: "complete", dedup_candidates: 0,
  };

  if (closeThreads.length > 0) {
    const closeProject = isRetroactive ? configuredProject().project : (existingSession?.project as string | undefined) || "default";
    try {
      threadSync = await syncThreadsToSupabase(closeThreads, closeProject, sessionId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[session_close] Thread sync threw:", message);
      threadSync = {
        attempted: closeThreads.length,
        synced: [],
        failed: closeThreads.map((t) => ({ id: t.id, error: message })),
        skipped: false,
        all_synced: false,
        dedup_coverage: "unavailable",
        dedup_candidates: 0,
      };
    }
  }

  // GIT-122: a close whose threads did not all land is retryable; mark the row
  // so the already-closed refusal lets the retry through.
  if (!threadSync.all_synced) closeCompliance.partial_persist = true;

  // Prune threads.json: only keep open threads — ONLY if the durable store
  // agrees. A partial sync means the local file is the only record of the
  // threads that did not land; discarding it would destroy them.
  try {
    if (!threadSync.all_synced) {
      console.error(
        `[session_close] Local thread prune SKIPPED — ${threadSync.failed.length} thread(s) did not reach Supabase (${threadSync.failed.map((f) => f.id).join(", ")}). ` +
        `threads.json retained in full; it is the only record of the unsynced threads.`
      );
      // GIT-117: mark what did not land so the next session_start keeps it
      // (whatever its age) and the next close writes it again.
      const failedIds = new Set(threadSync.failed.map((f) => f.id));
      const fileThreads = loadThreadsFile();
      const byId = new Map(fileThreads.map((t) => [t.id, t]));
      for (const t of closeThreads) {
        if (failedIds.has(t.id)) byId.set(t.id, { ...(byId.get(t.id) ?? {}), ...t, sync_pending: true });
      }
      saveThreadsFile([...byId.values()]);
    } else {
      const openThreadsOnly = closeThreads
        .filter(t => t.status === "open" || !t.status)
        .map(({ sync_pending: _written, ...t }) => t); // GIT-117: written now
      saveThreadsFile(openThreadsOnly);
      console.error(`[session_close] Pruned threads.json: ${openThreadsOnly.length} open threads (removed ${closeThreads.length - openThreadsOnly.length} resolved/archived)`);
    }
  } catch (err) {
    console.error("[session_close] Failed to prune threads.json (non-fatal):", err);
  }

  // Capture transcript if enabled (default true for CLI/DAC)
  // Split into two phases: sync ID extraction (fast) + async upload (fire-and-forget)
  let transcriptStatus: TranscriptStatus | undefined;
  const shouldCaptureTranscript = params.capture_transcript !== false &&
    (agentIdentity === "cli" || agentIdentity === "desktop");

  if (shouldCaptureTranscript) {
    // Phase 1: Find transcript and extract Claude session ID (sync, ~10ms)
    const transcriptFilePath = findTranscriptPath(params.transcript_path);
    if (transcriptFilePath) {
      const transcriptContent = fs.readFileSync(transcriptFilePath, "utf-8");
      const claudeSessionId = extractClaudeSessionId(transcriptContent, transcriptFilePath) || undefined;
      if (claudeSessionId) {
        sessionData.claude_code_session_id = claudeSessionId;
        console.error(`[session_close] Extracted Claude session ID: ${claudeSessionId}`);
      }

      // Phase 2: Upload transcript (fire-and-forget — was blocking ~500-5000ms).
      // Only where the store is provisioned for transcripts: setup.sql creates
      // neither the storage bucket nor the transcript_chunks table, so on a
      // customer store this wrote to objects that do not exist.
      const transcriptProject = isRetroactive ? configuredProject().project : (existingSession?.project as string | undefined);
      const transcriptStoreReady = hasSupabase() && await storeHasTable(getTableName("transcript_chunks"));
      if (!transcriptStoreReady) {
        console.error("[session_close] Store has no transcript_chunks table; transcript not uploaded");
      } else getEffectTracker().track("transcript", "session_close", async () => {
        const saveResult = await saveTranscript({
          session_id: sessionId,
          transcript: transcriptContent,
          format: "json",
          project: transcriptProject,
        });
        if (saveResult.success && saveResult.transcript_path) {
          console.error(`[session_close] Transcript saved: ${saveResult.transcript_path} (${saveResult.size_kb}KB)`);
          // Process transcript for semantic search (chained fire-and-forget)
          processTranscript(sessionId, transcriptContent, transcriptProject)
            .then(result => {
              if (result.success) {
                console.error(`[session_close] Transcript processed: ${result.chunksCreated} chunks`);
              }
            })
            .catch((err) => console.error("[session_close] Transcript processing failed:", err instanceof Error ? err.message : err));
        }
        // Return the result so a { success: false } save is counted as a failure (GIT-104).
        return saveResult;
      });
    }
  }

  // Auto-bridge Q6 answers to scar_usage records
  const normalizedScarsApplied = normalizeScarsApplied(params.closing_reflection?.scars_applied);
  // Auto-bridge surfaced scars to usage records whenever no explicit scars_to_record.
  // Fires even when Q6 is empty — Pass 1 matches confirmations, Pass 3 catches ignored scars.
  if (!params.scars_to_record || params.scars_to_record.length === 0) {
    const bridgedScars = bridgeScarsToUsageRecords(normalizedScarsApplied, sessionId, agentIdentity);
    if (bridgedScars.length > 0) {
      params = { ...params, scars_to_record: bridgedScars };
    }
  }

  // Pro: fetch blindspot data in parallel with session persistence
  let blindspotSnippet: string | null = null;
  const blindspotPromise = (async () => {
    if (!hasProInsights()) return;
    try {
      const endDate = new Date().toISOString();
      const startDate = new Date(Date.now() - 30 * 86400000).toISOString();
      const project = isRetroactive ? configuredProject().project : (existingSession?.project as string | undefined) || "default";
      const rawUsages = await queryScarUsageByDateRange(startDate, endDate, project);
      const usages = await enrichScarUsageTitles(rawUsages);
      blindspotSnippet = formatBlindspotSnippet(usages);
    } catch (error) {
      console.error("[session_close] Blindspot fetch failed (non-fatal):", error);
    }
  })();

  // 6. Persist to Supabase (direct REST API, bypasses ww-mcp)
  try {
    // Upsert session WITHOUT embedding (fast path)
    // Embedding + thread detection run fire-and-forget after
    //
    // GIT-74/R17: filter to the table's known columns. sessionData is built by
    // spreading the existing record, which on the Supabase-miss path is the
    // LOCAL file record — a different shape, carrying rendering fields like
    // `display`. One unknown key fails the whole upsert (PGRST204) and the
    // close reports FAILED, which is honest but fatal on a fresh install.
    //
    // Overriding rule: production-only columns (observations, child agents, the
    // Claude Code session id) are sent only if THIS store has them. On a store
    // provisioned from setup.sql they used to fail the entire close with PGRST204.
    const sessionsTable = getTableName("sessions");
    const sessionRow = await filterToStoreSessionColumns(sessionData, sessionsTable);
    // GIT-122: assert on the row id about to be written, not on a promise that
    // resolves. COMPLETE for the wrong row is the failure this guards.
    // Retroactive closes write a new row under a fresh id on purpose.
    if (sessionRow.id !== sessionId || (!isRetroactive && requestedId && !sessionIdsMatch(requestedId, String(sessionRow.id)))) {
      throw new Error(
        `refusing to write: row id ${String(sessionRow.id)} does not match the session being closed (${sessionId}, requested ${requestedId ?? "none"})`
      );
    }
    await Promise.all([
      supabase.directUpsert(sessionsTable, sessionRow),
      blindspotPromise,
    ]);
    sessionRowStored = true;

    // Tracked fire-and-forget embedding generation + session update + thread detection
    if (isEmbeddingAvailable()) {
      getEffectTracker().track("embedding", "session_close", async () => {
        const embeddingParts = [
          sessionData.session_title as string || "",
          params.closing_reflection?.what_worked || "",
          params.closing_reflection?.what_broke || "",
          ...(params.open_threads || []).map(t => typeof t === "string" ? t : t.text),
        ].filter(Boolean);
        const embeddingText = embeddingParts.join(" | ");
        if (embeddingText.length > 10) {
          const embeddingVector = await embed(embeddingText);
          if (embeddingVector) {
            const embeddingJson = JSON.stringify(embeddingVector);
            await saveSessionEmbedding(sessionId, embeddingJson);
            console.error("[session_close] Embedding saved to session");

            // Phase 5: Implicit thread detection (chained after embedding)
            const suggestProject: string = (existingSession?.project as string) || "default";
            const recentSessions = await loadRecentSessionEmbeddings(suggestProject, 30, 20);
            // GIT-69: project visibility is deliberate here — the suggestion
            // pass proposes threads to a human rather than silently merging.
            const threadEmbs = await loadOpenThreadEmbeddings(
              resolveThreadScope({ project: suggestProject as Project, sessionId }),
              "project"
            );
            if (recentSessions && threadEmbs) {
              const existing = loadSuggestions();
              const updated = detectSuggestedThreads(
                { session_id: sessionId, title: sessionData.session_title as string, embedding: embeddingVector },
                recentSessions,
                threadEmbs,
                existing
              );
              saveSuggestions(updated);
            }
          }
        }
      });
    }

    // Tracked fire-and-forget scar usage recording (was blocking ~200-500ms)
    // scars_to_record may now come from auto-bridge above
    if (params.scars_to_record && params.scars_to_record.length > 0) {
      const project = isRetroactive
        ? configuredProject().project
        : (existingSession!.project as string | undefined);
      getEffectTracker().track("scar_usage", "session_close_batch", () =>
        recordScarUsageBatch({
          scars: params.scars_to_record!,
          project,
        })
      );
    }

    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("session_close", latencyMs, 1);

    // Update relevance data for memories applied during session (GIT-109).
    // Structured confirm_scars decisions are the primary signal; Q6 scars_applied
    // entries count when they name a surfaced scar by id or exact title.
    const relevanceInput = buildRelevanceInput(getConfirmations(), getSurfacedScars(), normalizedScarsApplied);
    if (relevanceInput.appliedIds.length > 0 || Object.keys(relevanceInput.relevanceById).length > 0) {
      updateRelevanceData(sessionId, relevanceInput.appliedIds, relevanceInput.relevanceById).catch((err) => console.error("[session_close] updateRelevanceData failed:", err instanceof Error ? err.message : err));
    }

    // Compute timing breakdown from task_completion timestamps.
    // The human feels two things during close:
    //   1. Agent reflection: questions_displayed_at → human_asked_at (LLM writes 9-question payload)
    //   2. Tool execution: latency_ms (DB writes after human says "none" / gives corrections)
    // The human does NOT feel: human_asked_at → human_response_at (their own thinking time)
    let agentReflectionMs: number | undefined;
    let humanWaitTimeMs: number | undefined;
    if (params.task_completion && typeof params.task_completion === "object") {
      const tc = params.task_completion as unknown as Record<string, string>;
      // Agent reflection time = when questions shown → when closing prompt shown
      if (tc.questions_displayed_at && tc.human_asked_at) {
        const started = new Date(tc.questions_displayed_at).getTime();
        const askedHuman = new Date(tc.human_asked_at).getTime();
        if (!isNaN(started) && !isNaN(askedHuman) && askedHuman > started) {
          agentReflectionMs = askedHuman - started;
        }
      }
      // Human wait time = closing prompt → human responds
      if (tc.human_asked_at && tc.human_response_at) {
        const asked = new Date(tc.human_asked_at).getTime();
        const responded = new Date(tc.human_response_at).getTime();
        if (!isNaN(asked) && !isNaN(responded) && responded > asked) {
          humanWaitTimeMs = responded - asked;
        }
      }
    }

    // Record metrics
    recordMetrics({
      id: metricsId,
      session_id: sessionId,
      agent: agentIdentity as "cli" | "desktop" | "autonomous" | "local" | "cloud",
      tool_name: "session_close",
      tables_searched: [getTableName("sessions")],
      latency_ms: latencyMs,
      result_count: 1,
      phase_tag: "session_close",
      linear_issue: params.linear_issue,
      metadata: {
        close_type: params.close_type,
        learnings_created: learningsCount,
        scars_applied: closeCompliance.scars_applied,
        decisions_count: params.decisions?.length || 0,
        open_threads_count: params.open_threads?.length || 0,
        ceremony_duration_ms: params.ceremony_duration_ms,
        agent_reflection_ms: agentReflectionMs,
        human_wait_time_ms: humanWaitTimeMs,
        retroactive: isRetroactive,
      },
    }).catch(() => {});

    // Clear session state after successful close
    clearCurrentSession();

    // Generate agent-briefing.md for PMEM bridge
    const decisionsCount = params.decisions?.length || 0;
    await writeAgentBriefing(learningsCount, decisionsCount);

    // GIT-69 item 3 / R4: a partial persist is not a close. Report it
    // honestly AND keep the state needed to retry — cleaning up the session
    // files and payload here would destroy the recovery path while announcing
    // the failure, which is the crime in reverse.
    const partialPersist = !threadSync.all_synced;

    if (!partialPersist) {
      // GIT-21: Clean up session files (registry, per-session dir, legacy file)
      cleanupSessionFiles(sessionId);

      // Clean up payload file AFTER successful close (not before — crash safety)
      if (payloadConsumed) {
        try { fs.unlinkSync(payloadPath); } catch { /* already gone */ }
      }
    } else {
      console.error(
        `[session_close] Partial persist — retaining session files and payload for ${sessionId} so the close can be retried`
      );
    }

    const persistErrors = partialPersist
      ? [
          `PARTIAL: the session saved, but ${threadSync.failed.length} of ${threadSync.attempted} thread(s) did not reach Supabase — ${threadSync.failed.map((f) => `${f.id} (${f.error})`).join("; ")}. ` +
          `They are kept in threads.json and carried into the next session, whose close writes them again; session files were retained.`,
        ]
      : [];

    // GIT-70: coverage is a different axis from success. Every thread synced,
    // so all_synced is true and the close succeeds — but an incomplete
    // duplicate check means a duplicate row MAY have been created, and the
    // sync would report that as a successful write. Disclosed rather than
    // absorbed (R7): an omitted warning reads as "checked and clean".
    const coverageWarnings =
      threadSync.dedup_coverage !== "complete" && threadSync.attempted > 0
        ? [
            `Thread duplicate-check coverage was ${threadSync.dedup_coverage} ` +
            `(${threadSync.dedup_candidates} candidates considered). Threads synced successfully, ` +
            `but a duplicate may have been created for text matching a thread outside the checked set.`,
          ]
        : [];

    const allErrors = [...persistErrors, ...coverageWarnings, ...validation.warnings];

    // The session row is upserted above; a partial persist is threads, not the session.
    const display = formatCloseDisplay(sessionId, closeCompliance, params, learningsCount, !partialPersist, allErrors.length > 0 ? allErrors : undefined, transcriptStatus, blindspotSnippet, true);

    return {
      // The session row is durable; success also requires every thread to sync.
      ...writeResult(true),
      success: !partialPersist,
      session_id: sessionId,
      close_compliance: closeCompliance,
      validation_errors: allErrors.length > 0 ? allErrors : undefined,
      performance: perfData,
      display,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("session_close", latencyMs, 0);

    // Clear session state even on error (session is done either way)
    clearCurrentSession();

    const errorDisplay = formatCloseDisplay(sessionId, closeCompliance, params, learningsCount, false, [`Failed to persist session: ${errorMessage}`], transcriptStatus, blindspotSnippet, sessionRowStored);

    return {
      ...writeResult(sessionRowStored),
      success: false,
      session_id: sessionId,
      close_compliance: closeCompliance,
      validation_errors: [`Failed to persist session: ${errorMessage}`],
      performance: perfData,
      display: errorDisplay,
    };
  }
}
