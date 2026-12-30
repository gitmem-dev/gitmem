/**
 * GitMem Performance Metrics Service
 *
 * Tracks latency, result counts, and relevance signals for all GitMem tools.
 * Instrumentation layer for performance tracking.
 */

import { randomUUID as uuidv4 } from "crypto";
import * as supabase from "./supabase-client.js";
import { getEffectTracker } from "./effect-tracker.js";
import { hasSupabase } from "./tier.js";
import { getAgentIdentity } from "./agent-detection.js";

/**
 * Tool names that can be tracked
 */
export type ToolName =
  | "recall"
  | "search"
  | "log"
  | "session_start"
  | "session_refresh"
  | "session_close"
  | "create_learning"
  | "create_decision"
  | "record_scar_usage"
  | "record_scar_usage_batch"
  | "save_transcript"
  | "get_transcript"
  | "search_transcripts"
  | "analyze"
  | "graph_traverse"
  | "prepare_context"
  | "absorb_observations"
  | "list_threads"
  | "resolve_thread"
  | "create_thread"
  | "confirm_scars"
  | "reflect_scars"
  | "cleanup_threads"
  | "health";

/**
 * Phase tags for context
 */
export type PhaseTag =
  | "session_start"
  | "session_refresh"
  | "session_close"
  | "recall"
  | "learning_capture"
  | "decision_capture"
  | "scar_tracking"
  | "ad_hoc";

/**
 * Agent identities
 */
export type AgentIdentity =
  | "cli"
  | "desktop"
  | "autonomous"
  | "local"
  | "cloud";

/**
 * Metrics data for a query
 */
export interface QueryMetrics {
  id: string;
  session_id?: string;
  agent?: AgentIdentity;
  tool_name: ToolName;
  query_text?: string;
  tables_searched?: string[];
  latency_ms: number;
  result_count: number;
  similarity_scores?: number[];
  context_bytes?: number;
  phase_tag?: PhaseTag;
  linear_issue?: string;
  memories_surfaced?: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Performance targets
 */
export const PERFORMANCE_TARGETS: Record<ToolName, number> = {
  recall: 2000,
  search: 500,
  log: 500,
  session_start: 750,     // Lean start (was 1500)
  session_refresh: 750,   // Lean refresh (was 1500)
  session_close: 1500,    // Tightened (was 3000)
  create_learning: 3000,
  create_decision: 3000,
  record_scar_usage: 1000,
  record_scar_usage_batch: 2000,
  save_transcript: 5000,  // Large payload upload
  get_transcript: 3000,   // Retrieval
  search_transcripts: 3000, // Embedding + RPC
  analyze: 3000,          // Session analytics queries
  graph_traverse: 3000,   // Knowledge graph traversal
  prepare_context: 500,   // Same pipeline as search, different formatter
  absorb_observations: 500, // In-memory + optional upsert
  list_threads: 100,        // In-memory read
  resolve_thread: 100,      // In-memory mutation + file write
  create_thread: 100,       // In-memory mutation + file write
  confirm_scars: 500,       // In-memory validation + file write
  reflect_scars: 500,       // In-memory validation + file write
  cleanup_threads: 2000,    // Fetch all threads + lifecycle computation
  health: 100,              // In-memory read from EffectTracker
};

/**
 * Timer utility for tracking operation duration
 */
export class Timer {
  private startTime: number;
  private endTime?: number;

  constructor() {
    this.startTime = performance.now();
  }

  stop(): number {
    this.endTime = performance.now();
    return this.elapsed();
  }

  elapsed(): number {
    const end = this.endTime ?? performance.now();
    return Math.round(end - this.startTime);
  }
}

/**
 * GIT-73: session rows still being created, by session id.
 *
 * session_start creates its session row fire-and-forget and records its own
 * metrics at the same moment, and gitmem_query_metrics.session_id references
 * gitmem_sessions(id). Whichever request reached the store first decided
 * whether the metrics insert 409'd (FK violation). recall right after
 * session_start raced the same way.
 *
 * A metrics write for a session registered here waits for its row. If the row
 * did not land (or takes longer than the wait budget), the metrics row is
 * written without the FK and keeps the id in metadata.session_id — where
 * session_close already looks for it (GIT-109) — instead of being lost to a 409.
 * Entries stay after they settle so later writes know the answer too.
 */
const pendingSessionRows = new Map<string, Promise<boolean>>();
const SESSION_ROW_WAIT_MS = 15_000;

export function registerPendingSessionRow(sessionId: string, created: Promise<boolean>): void {
  pendingSessionRows.set(sessionId, created.catch(() => false));
}

/** For tests. */
export function clearPendingSessionRows(): void {
  pendingSessionRows.clear();
}

async function sessionRowLanded(sessionId: string): Promise<boolean | undefined> {
  const pending = pendingSessionRows.get(sessionId);
  if (!pending) return undefined; // not created by this process — nothing to wait for
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), SESSION_ROW_WAIT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending, budget]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Track a query and record metrics.
 *
 * Wrapped by Effect Tracker — failures are recorded instead of swallowed.
 * Callers can still use `.catch(() => {})` but failures will appear in health reports.
 */
export async function recordMetrics(metrics: QueryMetrics): Promise<void> {
  if (!hasSupabase()) return; // No-op on free tier — don't record failures
  // Auto-detect agent if not provided by caller
  const agent = metrics.agent || getAgentIdentity() || null;

  // GIT-73: never reference a session row that is not there yet.
  let sessionId = metrics.session_id || null;
  let metadata = metrics.metadata || {};
  if (sessionId && (await sessionRowLanded(sessionId)) === false) {
    metadata = { ...metadata, session_id: sessionId };
    sessionId = null;
  }

  const record: Record<string, unknown> = {
    id: metrics.id,
    session_id: sessionId,
    agent,
    tool_name: metrics.tool_name,
    query_text: metrics.query_text || null,
    tables_searched: metrics.tables_searched || null,
    latency_ms: metrics.latency_ms,
    result_count: metrics.result_count,
    similarity_scores: metrics.similarity_scores || null,
    context_bytes: metrics.context_bytes || null,
    phase_tag: metrics.phase_tag || null,
    linear_issue: metrics.linear_issue || null,
    memories_surfaced: metrics.memories_surfaced || null,
    metadata,
    created_at: new Date().toISOString(),
  };

  const tracker = getEffectTracker();
  await tracker.track("metrics", metrics.tool_name, () =>
    supabase.directUpsert("gitmem_query_metrics", record)
  );
}

/**
 * Re-export performance types from types/index.ts
 * Enhanced instrumentation for test harness validation
 */
export type {
  PerformanceData,
  PerformanceBreakdown,
  ComponentPerformance,
  DataSource,
  CacheStatus,
} from "../types/index.js";

import type {
  PerformanceData,
  PerformanceBreakdown,
  ComponentPerformance,
  DataSource,
  CacheStatus,
} from "../types/index.js";

/**
 * Build component performance data
 */
export function buildComponentPerformance(
  latencyMs: number,
  source: DataSource,
  networkCall: boolean,
  cacheStatus: CacheStatus = networkCall ? "miss" : "hit"
): ComponentPerformance {
  return {
    latency_ms: latencyMs,
    source,
    cache_status: cacheStatus,
    network_call: networkCall,
  };
}

/**
 * Count network calls from breakdown
 */
export function countNetworkCalls(breakdown?: PerformanceBreakdown): number {
  if (!breakdown) return 0;
  let count = 0;
  // Read operations
  if (breakdown.last_session?.network_call) count++;
  if (breakdown.scar_search?.network_call) count++;
  if (breakdown.decisions?.network_call) count++;
  if (breakdown.wins?.network_call) count++;
  if (breakdown.session_create?.network_call) count++;
  // Write operations
  if (breakdown.embedding?.network_call) count++;
  if (breakdown.upsert?.network_call) count++;
  if (breakdown.storage_write?.network_call) count++;
  return count;
}

export function buildPerformanceData(
  toolName: ToolName,
  latencyMs: number,
  resultCount: number,
  options?: {
    memoriesSurfaced?: string[];
    similarityScores?: number[];
    cache_hit?: boolean;
    cache_age_ms?: number;
    search_mode?: "local" | "remote";
    // Detailed instrumentation
    breakdown?: PerformanceBreakdown;
  }
): PerformanceData {
  const targetMs = PERFORMANCE_TARGETS[toolName];
  const networkCallsMade = countNetworkCalls(options?.breakdown);
  const fullyLocal = networkCallsMade === 0;

  return {
    // Legacy fields
    latency_ms: latencyMs,
    target_ms: targetMs,
    meets_target: latencyMs <= targetMs,
    result_count: resultCount,
    memories_surfaced: options?.memoriesSurfaced,
    similarity_scores: options?.similarityScores,
    cache_hit: options?.cache_hit ?? fullyLocal,
    cache_age_ms: options?.cache_age_ms,
    search_mode: options?.search_mode,

    // Detailed instrumentation for test harness
    total_latency_ms: latencyMs,
    network_calls_made: networkCallsMade,
    fully_local: fullyLocal,
    breakdown: options?.breakdown,
  };
}

/**
 * Calculate response size in bytes (approximate)
 */
export function calculateContextBytes(data: unknown): number {
  return new TextEncoder().encode(JSON.stringify(data)).length;
}

/**
 * Wrap an async operation with timing and metrics
 */
export async function withMetrics<T>(
  toolName: ToolName,
  operation: () => Promise<T>,
  options?: {
    sessionId?: string;
    agent?: AgentIdentity;
    queryText?: string;
    tablesSearched?: string[];
    phaseTag?: PhaseTag;
    linearIssue?: string;
  }
): Promise<{ result: T; metrics: QueryMetrics }> {
  const timer = new Timer();
  const metricsId = uuidv4();

  const result = await operation();

  const latencyMs = timer.stop();

  // Extract result count and memories from result if available
  let resultCount = 0;
  let memoriesSurfaced: string[] | undefined;
  let similarityScores: number[] | undefined;

  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;

    // Handle different result shapes
    if (Array.isArray(r.scars)) {
      resultCount = r.scars.length;
      memoriesSurfaced = (r.scars as Array<{ id: string }>).map((s) => s.id);
      similarityScores = (r.scars as Array<{ similarity?: number }>)
        .map((s) => s.similarity)
        .filter((s): s is number => s !== undefined);
    } else if (Array.isArray(r.relevant_scars)) {
      resultCount = r.relevant_scars.length;
      memoriesSurfaced = (r.relevant_scars as Array<{ id: string }>).map(
        (s) => s.id
      );
      similarityScores = (r.relevant_scars as Array<{ similarity?: number }>)
        .map((s) => s.similarity)
        .filter((s): s is number => s !== undefined);
    } else if (r.learning_id) {
      resultCount = 1;
    } else if (r.decision_id) {
      resultCount = 1;
    } else if (r.usage_id) {
      resultCount = 1;
    } else if (r.session_id) {
      resultCount = 1;
    }
  }

  const metrics: QueryMetrics = {
    id: metricsId,
    session_id: options?.sessionId,
    agent: options?.agent,
    tool_name: toolName,
    query_text: options?.queryText,
    tables_searched: options?.tablesSearched,
    latency_ms: latencyMs,
    result_count: resultCount,
    similarity_scores: similarityScores,
    context_bytes: calculateContextBytes(result),
    phase_tag: options?.phaseTag,
    linear_issue: options?.linearIssue,
    memories_surfaced: memoriesSurfaced,
  };

  // Record metrics asynchronously (don't await)
  recordMetrics(metrics).catch(() => {});

  return { result, metrics };
}

/**
 * Update metrics with relevance data (called at session close)
 *
 * For every metric row of the session that surfaced memories, records which of
 * those memories were applied and how relevant each confirmed one was rated.
 * Stored inside the row's existing `metadata` JSONB as `memories_applied`
 * (UUIDs) and `memory_relevance` ({ uuid: "high" | "low" | "noise" }).
 *
 * GIT-109: this used to upsert a `memories_applied` column that
 * gitmem_query_metrics has never had. It now PATCHes the existing row and
 * merges into `metadata`, so no column beyond the 1.8.0 schema is written.
 *
 * Wrapped by Effect Tracker — failures are visible in health reports.
 */
export async function updateRelevanceData(
  sessionId: string,
  memoriesApplied: string[],
  relevanceById: Record<string, string> = {}
): Promise<void> {
  if (!hasSupabase()) return;
  const tracker = getEffectTracker();
  await tracker.track("relevance_update", sessionId, async () => {
    // Get all metrics for this session that surfaced memories. recall rows
    // carry the session in metadata.session_id (no FK race); others in the column.
    const metrics = await supabase.directQuery<{
      id: string;
      memories_surfaced?: string[] | null;
      metadata?: Record<string, unknown> | null;
    }>("gitmem_query_metrics", {
      select: "id,memories_surfaced,metadata",
      filters: { or: `(session_id.eq.${sessionId},metadata->>session_id.eq.${sessionId})` },
      limit: 200,
    });

    if (!metrics || !Array.isArray(metrics)) return;

    for (const metric of metrics) {
      const surfaced = Array.isArray(metric.memories_surfaced) ? metric.memories_surfaced : [];
      const applied = surfaced.filter((id) => memoriesApplied.includes(id));
      const relevance = Object.fromEntries(
        surfaced.filter((id) => id in relevanceById).map((id) => [id, relevanceById[id]])
      );
      if (applied.length === 0 && Object.keys(relevance).length === 0) continue;

      const patched = await supabase.directPatch("gitmem_query_metrics", { id: `eq.${metric.id}` }, {
        metadata: { ...(metric.metadata ?? {}), memories_applied: applied, memory_relevance: relevance },
      });
      // GIT-119: 0 rows = relevance not recorded; throw so the tracker counts it.
      if (patched.count === 0) throw new Error(`relevance for metrics row ${metric.id} updated no row`);
    }
  });
}

/**
 * Detect re-query pattern (similar query with different terms)
 */
export async function detectRequery(
  sessionId: string,
  currentQuery: string,
  toolName: ToolName
): Promise<boolean> {
  if (!hasSupabase()) return false;
  try {
    // Get recent queries from same session
    const recentMetrics = await supabase.listRecords<{
      created_at: string;
    }>({
      table: "gitmem_query_metrics",
      filters: { session_id: sessionId, tool_name: toolName },
      limit: 5,
    });

    if (!recentMetrics || !Array.isArray(recentMetrics)) return false;

    // Simple heuristic: if we have multiple queries in short succession, it's a re-query
    const recentCount = recentMetrics.filter((m) => {
      const created = new Date(m.created_at);
      const now = new Date();
      const diffMs = now.getTime() - created.getTime();
      return diffMs < 60000; // Within last minute
    }).length;

    return recentCount >= 2;
  } catch (error) {
    return false;
  }
}
