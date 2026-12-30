/**
 * GitMem MCP Startup Service
 *
 * Initializes local vector search at server startup.
 * Loads all scars once from Supabase, builds in-memory index.
 * Provides cache management (status, flush, health check).
 *
 * Solves:
 * - Cache consistency (no file-based cache race conditions)
 * - 500-employees-at-8AM (no Supabase contention during session_start)
 * - Cross-container consistency (same data = same results)
 *
 *
 */

import * as fs from "fs";
import * as path from "path";
import { isConfigured, loadScarsWithEmbeddings, loadLearningsManifest, loadLearningsByIds, getLearningsFingerprint, getSupabaseUrl } from "./supabase-client.js";
import { computeStoreKey, readVectorCache, readVectorCacheBase, planDelta, assembleDelta, writeVectorCache, tryAcquireDownloadLock, waitForLeaderCache } from "./vector-disk-cache.js";
import type { StoreFingerprint } from "./vector-disk-cache.js";
import { getTableName } from "./tier.js";
import { getGitmemDir, isStarterLearning } from "./gitmem-dir.js";
import { tightenPrivateFileSync, wasReadableByOthers } from "./private-file.js";
import {
  initializeLocalSearch,
  reinitializeLocalSearch,
  isLocalSearchReady,
  getLocalVectorSearch,
  getCacheMetadata,
  setCacheTtl,
  clearLocalSearch,
} from "./local-vector-search.js";
import { getConfig, recallExcludedTypes, recallExcludesStarters, shouldUseLocalSearch } from "./config.js";
import { diffThreads, describeThreadDrift } from "./thread-drift.js";
import type { ThreadDriftStatus } from "./thread-drift.js";
import { loadThreadsFile } from "./thread-manager.js";
import { listThreadsFromSupabase } from "./thread-supabase.js";
import { resolveThreadScope } from "./thread-scope.js";
import type { Project } from "../types/index.js";

// Track startup state — unified cache, no per-project partitioning
const UNIFIED_KEY = "__all__";
const startupCompleted: Map<string, boolean> = new Map();
const startupPromises: Map<string, Promise<void>> = new Map();
let backgroundRefreshInterval: ReturnType<typeof setInterval> | null = null;

/**
 * What the store held when the index was last loaded from it, or null when the
 * index did not come from a successful load (GitHub issue 65).
 */
let indexFingerprint: StoreFingerprint | null = null;

/**
 * Persist scars to disk for hook process consumption.
 *
 * Hook processes (e.g., auto-retrieve-hook.sh → quick-retrieve.js) run as
 * separate child processes without the MCP server's env vars or in-memory
 * cache. This writes a stripped-down scar file (no embeddings) that hook
 * processes can read for keyword search.
 */
/** @internal exported for tests */
export function persistScarsForHooks(scars: ScarWithEmbedding[]): void {
  try {
    const gitmemDir = path.join(getGitmemDir(), "cache");
    if (!fs.existsSync(gitmemDir)) {
      fs.mkdirSync(gitmemDir, { recursive: true });
    }

    // Strip embeddings (large) — hooks only need searchable fields
    // The hook does not see the server's settings, so GITMEM_RECALL_WINS and GITMEM_RECALL_STARTERS are applied here.
    const excludeTypes = recallExcludedTypes();
    const excludeStarters = recallExcludesStarters();
    const kept = scars.filter((s) =>
      !excludeTypes.includes(String(s.learning_type || "scar")) && !(excludeStarters && isStarterLearning(s)));
    const stripped = kept.map((s) => ({
      id: s.id,
      title: s.title,
      description: s.description,
      severity: s.severity,
      counter_arguments: s.counter_arguments,
      project: s.project,
      keywords: s.keywords,
      why_this_matters: s.why_this_matters,
      action_protocol: s.action_protocol,
      self_check_criteria: s.self_check_criteria,
    }));

    // Owner-only, like the vector disk cache: this holds learning text (GIT-109).
    // chmod as well, because `mode` only applies when the file is first created
    // and installs before this fix already have a 0644 file.
    const cachePath = path.join(gitmemDir, "hook-scars.json");
    fs.writeFileSync(cachePath, JSON.stringify(stripped), { mode: 0o600 });
    fs.chmodSync(cachePath, 0o600);
    console.error(`[startup] Persisted ${stripped.length} scars to ${cachePath} for hook processes`);
  } catch (error) {
    // Non-fatal — hooks will just return nothing
    console.error("[startup] Failed to persist scars for hooks:", error);
  }
}

/**
 * Tighten config.json and license-cache.json to owner-only at server start.
 *
 * activate and the license cache write these through writePrivateFileSync, but
 * an install that never runs activate again keeps the 0644 file an earlier
 * version wrote. Same lesson as hook-scars.json above (GIT-109): `mode` only
 * applies on creation, so an existing file needs a chmod. A failure never stops
 * the server. POSIX only; Windows is a no-op.
 */
/** @internal exported for tests */
export function tightenCredentialFiles(): void {
  for (const name of ["config.json", "license-cache.json"]) {
    try {
      const filePath = path.join(getGitmemDir(), name);
      const result = tightenPrivateFileSync(filePath);
      if (result.tightenError) {
        console.error(`[startup] Could not restrict ${name} to its owner (${result.tightenError}). Run: chmod 600 ${filePath}`);
      } else if (wasReadableByOthers(result)) {
        console.error(`[startup] Restricted ${name} to its owner (was ${(result.previousMode as number).toString(8).padStart(4, "0")})`);
      }
    } catch (error) {
      // Non-fatal — the server starts either way
      console.error(`[startup] Failed to restrict ${name}:`, error);
    }
  }
}

// Scar record from database (with embedding)
interface ScarWithEmbedding {
  id: string;
  title: string;
  description: string;
  severity: string;
  counter_arguments?: string[];
  project?: string;
  embedding?: number[];
  updated_at?: string;
  keywords?: string[];
  decay_multiplier?: number;
  why_this_matters?: string;
  action_protocol?: string[];
  self_check_criteria?: string[];
  [key: string]: unknown;
}

/** Rows the bulk load and the delta manifest both cap at. */
const INDEX_ROW_LIMIT = 500;

/**
 * GIT-98 per-row delta: bring a cache from this store up to date by fetching
 * only the rows whose updated_at moved. Returns null — and the caller does the
 * full download — when there is no base to reuse or anything goes wrong.
 */
async function deltaSyncFromCache(storeKey: string, fingerprint: StoreFingerprint): Promise<ScarWithEmbedding[] | null> {
  const base = readVectorCacheBase<ScarWithEmbedding>(storeKey);
  if (!base || base.length === 0) return null;
  const startTime = Date.now();
  try {
    const manifest = await loadLearningsManifest(INDEX_ROW_LIMIT);
    // An empty manifest is more likely a transient failure than an emptied
    // store; let the full download decide.
    if (manifest.length === 0) return null;
    const plan = planDelta(base, manifest);
    const fetched = plan.fetchIds.length > 0 ? await loadLearningsByIds<ScarWithEmbedding>(plan.fetchIds) : [];
    const rows = assembleDelta(manifest, plan, fetched);
    console.error(
      `[startup] Vector cache DELTA: ${rows.length} learnings in ${Date.now() - startTime}ms — ` +
      `${plan.reuse.size} reused from disk, ${fetched.length} fetched, ${plan.dropped} dropped (bulk download skipped)`
    );
    if (rows.length > 0) writeVectorCache(storeKey, fingerprint, rows);
    return rows;
  } catch (error) {
    console.error("[startup] Delta sync failed, falling back to full download:", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Load all learnings with embeddings from Supabase
 *
 * Uses direct Supabase REST API (bypasses ww-mcp) to get embedding vectors.
 * ww-mcp doesn't return embeddings by default to avoid bloated responses.
 *
 * NOTE: Now loads all learning types (scars, patterns, wins, anti-patterns),
 * not just scars. This fixes the issue where ~64 patterns were being ignored.
 */
/** @internal exported for tests (GIT-98 delta sync). */
export async function loadScarsFromSupabase(options: { bypassDiskCache?: boolean } = {}): Promise<{
  scars: ScarWithEmbedding[];
  latestUpdatedAt: string | null;
  source: "disk" | "network" | "disk-stale";
  /**
   * GIT-118: false when the store could not be read. `scars` is then the last
   * disk cache (possibly stale) or [] — never to be mistaken for "the store is
   * empty", which is ok: true with no rows.
   */
  ok: boolean;
  error?: string;
  /** What the store held just before the load. */
  fingerprint: StoreFingerprint;
}> {
  const startTime = Date.now();

  // GIT-98: ask the store what it holds (one row, a few hundred bytes) before
  // paying for the bulk download. Observed BEFORE the download on purpose: if
  // the store changes mid-load the cache is merely stale and the next start
  // reloads, which is the safe direction.
  const storeKey = computeStoreKey(getSupabaseUrl(), getTableName("learnings"));
  const fingerprint = await getLearningsFingerprint();

  if (!options.bypassDiskCache) {
    const cached = readVectorCache<ScarWithEmbedding>(storeKey, fingerprint);
    if (cached.hit) {
      console.error(
        `[startup] Vector cache HIT: ${cached.rows.length} learnings from disk in ${Date.now() - startTime}ms ` +
        `(${cached.bytesOnDisk} bytes on disk, bulk download skipped)`
      );
      return { scars: cached.rows, latestUpdatedAt: fingerprint.latestUpdatedAt, source: "disk", ok: true, fingerprint };
    }
    console.error(`[startup] Vector cache MISS: ${cached.reason}`);
  }

  // Single-flight the download across processes. A fan-out starts N workers at
  // once and a single store write invalidates the cache for all of them, so
  // without this a miss costs N identical downloads.
  let releaseLock = tryAcquireDownloadLock(storeKey);
  if (!releaseLock && !options.bypassDiskCache && fingerprint.count >= 0) {
    console.error("[startup] Another process is downloading the index — waiting for its cache");
    const fromLeader = await waitForLeaderCache<ScarWithEmbedding>(storeKey, fingerprint);
    if (fromLeader) {
      console.error(
        `[startup] Vector cache HIT (via leader): ${fromLeader.rows.length} learnings in ${Date.now() - startTime}ms, bulk download skipped`
      );
      return { scars: fromLeader.rows, latestUpdatedAt: fingerprint.latestUpdatedAt, source: "disk", ok: true, fingerprint };
    }
    console.error("[startup] Leader did not produce a usable cache — downloading");
  }
  releaseLock = releaseLock ?? (() => {});

  try {
    // GIT-98: a miss is usually a handful of changed rows, not a new store.
    // cache-flush (bypassDiskCache) always takes the full download.
    if (!options.bypassDiskCache && fingerprint.count >= 0) {
      const synced = await deltaSyncFromCache(storeKey, fingerprint);
      if (synced) {
        return { scars: synced, latestUpdatedAt: synced[0]?.updated_at || null, source: "network", ok: true, fingerprint };
      }
    }

    console.error(`[startup] Loading ALL learnings with embeddings from Supabase (cross-project)`);

    // Load ALL learnings across projects — semantic similarity handles relevance
    const learnings = await loadScarsWithEmbeddings<ScarWithEmbedding>(undefined, INDEX_ROW_LIMIT);

    const elapsed = Date.now() - startTime;
    console.error(`[startup] Loaded ${learnings.length} learnings in ${elapsed}ms`);

    // Log embedding stats
    const withEmbeddings = learnings.filter((s) => s.embedding && Array.isArray(s.embedding));
    console.error(`[startup] ${withEmbeddings.length}/${learnings.length} learnings have embeddings`);

    // Get latest updated_at for staleness tracking
    const latestUpdatedAt = learnings.length > 0 ? learnings[0].updated_at || null : null;

    // Never cache an empty result: an empty download is far more often a
    // transient failure than a genuinely empty store, and caching it would make
    // the failure sticky.
    if (learnings.length > 0) {
      writeVectorCache(storeKey, fingerprint, learnings);
    }

    return { scars: learnings, latestUpdatedAt, source: "network", ok: true, fingerprint };
  } catch (error) {
    // GIT-118: this returned [] with no flag, and every caller reinitialised
    // the index and the hooks' scar cache with it — one failed request emptied
    // recall until the next successful load. Say it failed, and offer the last
    // disk cache (possibly stale) for a caller that has nothing better.
    const message = error instanceof Error ? error.message : String(error);
    console.error("[startup] Failed to load learnings:", message);
    const stale = readVectorCacheBase<ScarWithEmbedding>(storeKey);
    return stale && stale.length > 0
      ? { scars: stale, latestUpdatedAt: stale[0]?.updated_at || null, source: "disk-stale", ok: false, error: message, fingerprint }
      : { scars: [], latestUpdatedAt: null, source: "network", ok: false, error: message, fingerprint };
  } finally {
    releaseLock();
  }
}

/**
 * Get remote learning count and latest updated_at for health check
 *
 * Uses direct Supabase REST API for consistency with loadScarsFromSupabase.
 * NOTE: Now loads all learning types (scars, patterns, wins, anti-patterns).
 */
async function getRemoteScarStats(): Promise<{
  count: number;
  latestUpdatedAt: string | null;
}> {
  try {
    // Import directQuery here to avoid circular dependency issues
    const { directQuery } = await import("./supabase-client.js");

    // Quick query to get count and latest timestamp (no embeddings needed)
    // Cross-project — matches unified cache loading
    // Filter embedding=not.is.null to match cache indexing (which skips entries without embeddings)
    const learnings = await directQuery<{ id: string; updated_at?: string }>(getTableName("learnings"), {
      select: "id,updated_at",
      filters: {
        learning_type: "in.(scar,pattern,win,anti_pattern)",
        embedding: "not.is.null",
        is_active: "eq.true",
      },
      order: "updated_at.desc",
      limit: 500,
    });

    return {
      count: learnings.length,
      latestUpdatedAt: learnings.length > 0 ? learnings[0].updated_at || null : null,
    };
  } catch (error) {
    console.error("[startup] Failed to get remote stats:", error);
    return { count: -1, latestUpdatedAt: null };
  }
}

/**
 * Initialize GitMem MCP server
 *
 * Call this at server startup to pre-load the scar index.
 * Subsequent session_start calls will use the in-memory index.
 */
export async function initializeGitMem(_project?: Project): Promise<{
  success: boolean;
  scar_count: number;
  elapsed_ms: number;
  search_mode: "local" | "remote";
  error?: string;
}> {
  const startTime = Date.now();
  const config = getConfig();

  // Set TTL from config (unified cache)
  setCacheTtl(config.cacheTtlMinutes);

  // If remote mode, skip local initialization
  if (!shouldUseLocalSearch()) {
    console.error("[startup] Remote search mode, skipping local initialization");
    return {
      success: true,
      scar_count: 0,
      elapsed_ms: Date.now() - startTime,
      search_mode: "remote",
    };
  }

  // Check if Supabase is configured
  if (!isConfigured()) {
    console.warn("[startup] Supabase not configured, local search disabled");
    return {
      success: false,
      scar_count: 0,
      elapsed_ms: Date.now() - startTime,
      search_mode: "local",
      error: "Supabase not configured",
    };
  }

  try {
    // Load ALL scars from Supabase (cross-project unified cache)
    const loaded = await loadScarsFromSupabase();
    const { scars, latestUpdatedAt } = loaded;

    if (!loaded.ok) {
      // GIT-118: the store could not be read. Serve the last disk cache if
      // there is one (stale beats empty), leave the hooks' cache alone, report
      // failure so ensureInitialized tries again, and retry in the background.
      if (scars.length > 0) await initializeLocalSearch(scars, undefined, latestUpdatedAt || undefined);
      scheduleReloadRetry(loaded.error ?? "store unreachable");
      return {
        success: false,
        scar_count: getLocalVectorSearch().getScarCount(),
        elapsed_ms: Date.now() - startTime,
        search_mode: "local",
        error: `could not load learnings from the store (${loaded.error})${scars.length > 0 ? `; serving ${scars.length} from the disk cache, possibly stale` : ""}`,
      };
    }

    // Initialize unified local vector search. GIT-118: if an earlier failed
    // start left the stale disk copy in the index, replace it — initialize()
    // is a no-op on an index that is already initialized.
    if (getLocalVectorSearch().getScarCount() > 0) {
      await reinitializeLocalSearch(scars, undefined, latestUpdatedAt || undefined);
    } else {
      await initializeLocalSearch(scars, undefined, latestUpdatedAt || undefined);
    }
    indexFingerprint = loaded.fingerprint;
    clearReloadRetry();

    // Persist scars to disk for hook processes (no embeddings)
    persistScarsForHooks(scars);

    const elapsed = Date.now() - startTime;
    const scarCount = getLocalVectorSearch().getScarCount();

    console.error(`[startup] GitMem initialized: ${scarCount} scars indexed (cross-project) in ${elapsed}ms`);

    return {
      success: true,
      scar_count: scarCount,
      elapsed_ms: elapsed,
      search_mode: "local",
    };
  } catch (error) {
    const elapsed = Date.now() - startTime;
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error("[startup] GitMem initialization failed:", errorMsg);

    return {
      success: false,
      scar_count: 0,
      elapsed_ms: elapsed,
      search_mode: "local",
      error: errorMsg,
    };
  }
}

/**
 * Ensure GitMem is initialized (idempotent)
 *
 * Safe to call multiple times - only initializes once.
 */
export async function ensureInitialized(_project?: Project): Promise<void> {
  if (!shouldUseLocalSearch()) {
    return; // Remote mode, nothing to initialize
  }

  if (startupCompleted.get(UNIFIED_KEY) && isLocalSearchReady()) {
    return;
  }

  const existing = startupPromises.get(UNIFIED_KEY);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    const result = await initializeGitMem();
    startupCompleted.set(UNIFIED_KEY, result.success);
    if (!result.success) {
      console.warn(`[startup] GitMem not fully initialized: ${result.error}`);
      // GIT-118: a failed init was cached as this promise forever, so no later
      // call ever tried again. Forget it; the next call (or the retry) loads.
      startupPromises.delete(UNIFIED_KEY);
    }
  })();

  startupPromises.set(UNIFIED_KEY, promise);
  return promise;
}

/**
 * Check if local search is available
 */
export function isLocalSearchAvailable(_project?: Project): boolean {
  if (!shouldUseLocalSearch()) {
    return false; // Remote mode
  }
  return isLocalSearchReady();
}

/**
 * Get initialization status
 */
export function getInitStatus(): {
  complete: boolean;
  search_mode: "local" | "remote";
  default_ready: boolean;
} {
  const config = getConfig();
  return {
    complete: startupCompleted.get(UNIFIED_KEY) ?? false,
    search_mode: config.resolvedSearchMode,
    default_ready: isLocalSearchReady(),
  };
}

// ============================================================================
// CACHE MANAGEMENT
// ============================================================================

export interface CacheStatus {
  search_mode: "local" | "remote";
  initialized: boolean;
  scar_count: number;
  loaded_at: string | null;
  age_minutes: number;
  ttl_minutes: number;
  is_stale: boolean;
  latest_scar_updated_at: string | null;
}

export interface CacheHealth {
  /**
   * GIT-69 item 2 / R9a: `unverifiable` is the honest middle state — no known
   * divergence, but the check did not complete over every covered store.
   * `healthy` is earned, never defaulted.
   */
  status: "healthy" | "unverifiable" | "stale" | "out_of_sync" | "unavailable";
  local_scar_count: number;
  remote_scar_count: number;
  local_latest_updated_at: string | null;
  remote_latest_updated_at: string | null;
  needs_refresh: boolean;
  details: string;
  /**
   * Thread-store parity. `ad5ca35a`: cache-health reported healthy on scar
   * parity alone while two threads were demonstrably divergent — "healthy"
   * asserted from one covered store is a claim of completeness never checked.
   */
  threads?: ThreadCacheHealth;
}

export interface ThreadCacheHealth {
  status: ThreadDriftStatus | "unavailable";
  local_count: number;
  remote_count: number;
  drift_count: number;
  unattributable_count: number;
  /** Bounded sample — full lists can be large; see details for totals. */
  divergent_ids: string[];
  details: string;
}

export interface CacheFlushResult {
  success: boolean;
  previous_scar_count: number;
  new_scar_count: number;
  elapsed_ms: number;
  error?: string;
}

/**
 * Get cache status for a project
 */
export function getCacheStatus(_project?: Project): CacheStatus {
  const config = getConfig();
  const metadata = getCacheMetadata();

  if (config.resolvedSearchMode === "remote") {
    return {
      search_mode: "remote",
      initialized: true,
      scar_count: 0,
      loaded_at: null,
      age_minutes: 0,
      ttl_minutes: config.cacheTtlMinutes,
      is_stale: false,
      latest_scar_updated_at: null,
    };
  }

  if (!metadata) {
    return {
      search_mode: "local",
      initialized: false,
      scar_count: 0,
      loaded_at: null,
      age_minutes: 0,
      ttl_minutes: config.cacheTtlMinutes,
      is_stale: true,
      latest_scar_updated_at: null,
    };
  }

  return {
    search_mode: "local",
    initialized: true,
    scar_count: metadata.scarCount,
    loaded_at: metadata.loadedAt.toISOString(),
    age_minutes: metadata.ageMinutes,
    ttl_minutes: config.cacheTtlMinutes,
    is_stale: metadata.isStale,
    latest_scar_updated_at: metadata.latestUpdatedAt,
  };
}

/**
 * Check cache health against remote Supabase
 */
export async function checkCacheHealth(project?: Project): Promise<CacheHealth> {
  const config = getConfig();

  if (config.resolvedSearchMode === "remote") {
    return {
      status: "healthy",
      local_scar_count: 0,
      remote_scar_count: 0,
      local_latest_updated_at: null,
      remote_latest_updated_at: null,
      needs_refresh: false,
      details: "Remote search mode - no local cache to check",
    };
  }

  const metadata = getCacheMetadata();
  if (!metadata) {
    return {
      status: "unavailable",
      local_scar_count: 0,
      remote_scar_count: -1,
      local_latest_updated_at: null,
      remote_latest_updated_at: null,
      needs_refresh: true,
      details: "Local search not initialized",
    };
  }

  // Get remote stats (cross-project, matching unified cache)
  const remoteStats = await getRemoteScarStats();

  const localCount = metadata.scarCount;
  const remoteCount = remoteStats.count;
  const localLatest = metadata.latestUpdatedAt;
  const remoteLatest = remoteStats.latestUpdatedAt;

  // Determine health status
  let status: CacheHealth["status"] = "healthy";
  let needsRefresh = false;
  let details = "Cache is current";

  if (metadata.isStale) {
    status = "stale";
    needsRefresh = true;
    details = `Cache age (${metadata.ageMinutes}min) exceeds TTL (${config.cacheTtlMinutes}min)`;
  } else if (remoteCount !== localCount) {
    status = "out_of_sync";
    needsRefresh = true;
    details = `Count mismatch: local=${localCount}, remote=${remoteCount}`;
  } else if (remoteLatest && localLatest && remoteLatest !== localLatest) {
    status = "out_of_sync";
    needsRefresh = true;
    details = `Timestamp mismatch: local=${localLatest}, remote=${remoteLatest}`;
  }

  // GIT-69 item 2: threads are a covered store too. "Healthy" now requires
  // parity on every store checked, not scars alone (ad5ca35a).
  //
  // Note the asymmetry, deliberate: scars are compared cross-project because
  // the local cache is unified, while threads are project-scoped by schema.
  // So `project` is load-bearing for this half of the check and ignored for
  // the other — which is why it was `_project` until now.
  const threads = await checkThreadHealth(project);

  if (threads.status === "drift") {
    status = "out_of_sync";
    needsRefresh = true;
    details = `${details}; ${threads.details}`;
  } else if (
    (threads.status === "unverifiable" || threads.status === "unavailable") &&
    status === "healthy"
  ) {
    // R9a: no known divergence, but the check did not complete. Neither lie
    // is available — not green, not drift.
    status = "unverifiable";
    details = threads.details;
  } else if (threads.status !== "healthy") {
    details = `${details}; ${threads.details}`;
  }

  return {
    status,
    local_scar_count: localCount,
    remote_scar_count: remoteCount,
    local_latest_updated_at: localLatest,
    remote_latest_updated_at: remoteLatest,
    needs_refresh: needsRefresh,
    details,
    threads,
  };
}

/**
 * Diff the local thread cache against the project's remote thread scope.
 *
 * A failed remote read reports `unavailable` rather than falling through to a
 * scar-only verdict — silently omitting a store you could not reach and still
 * printing "healthy" is precisely the ad5ca35a defect. R7's no-silent-
 * truncation invariant, applied to a read.
 */
async function checkThreadHealth(project?: Project): Promise<ThreadCacheHealth> {
  const scope = resolveThreadScope(project ? { project } : undefined);

  let remote: { id: string; status?: string }[] | null = null;
  try {
    const rows = await listThreadsFromSupabase(scope, { statusFilter: "open" });
    remote = rows ? rows.map((t) => ({ id: t.id, status: t.status })) : null;
  } catch (error) {
    console.error(
      "[startup] Thread health check failed:",
      error instanceof Error ? error.message : error
    );
  }

  if (remote === null) {
    return {
      status: "unavailable",
      local_count: 0,
      remote_count: -1,
      drift_count: 0,
      unattributable_count: 0,
      divergent_ids: [],
      details: `threads unavailable: could not read the remote store for project ${scope.project} — thread parity NOT checked`,
    };
  }

  const local = loadThreadsFile()
    .filter((t) => t.status === "open")
    .map((t) => ({ id: t.id, status: t.status }));

  const drift = diffThreads(local, remote);

  return {
    status: drift.status,
    local_count: local.length,
    remote_count: remote.length,
    drift_count: drift.drift_count,
    unattributable_count: drift.unattributable_local.length,
    divergent_ids: [
      ...drift.divergent.map((d) => d.id),
      ...drift.only_remote,
    ].slice(0, 20),
    details: describeThreadDrift(drift),
  };
}

/**
 * Flush and reload the cache. A flush is the user saying "I do not trust what
 * you have": the disk cache is bypassed (GIT-98) and rewritten.
 */
export async function flushCache(_project?: Project): Promise<CacheFlushResult> {
  return reloadIndex({ bypassDiskCache: true });
}

/**
 * GIT-118: bring the index up to date after a write (create_learning). Uses
 * the per-row delta (GIT-98), so a new learning costs its own row rather than
 * the whole index — cheap enough for the tool to await and report.
 */
export async function refreshIndexAfterWrite(_project?: Project): Promise<CacheFlushResult> {
  return reloadIndex({ bypassDiskCache: false });
}

/**
 * The periodic refresh: pick up what other processes wrote. A store that has
 * not changed costs one fingerprint request (a few hundred bytes); one that has
 * costs its changed rows. It used to be a flush, so every server downloaded the
 * whole index every 15 minutes (GitHub issue 65).
 *
 * Compared with the index in memory, not with the disk cache, so it holds with
 * GITMEM_VECTOR_DISK_CACHE off too. An unreadable fingerprint proves nothing
 * and falls through to the reload.
 */
async function refreshIfChanged(): Promise<CacheFlushResult & { unchanged?: boolean }> {
  const startTime = Date.now();
  if (indexFingerprint && getConfig().resolvedSearchMode !== "remote") {
    const now = await getLearningsFingerprint();
    if (now.count >= 0 && now.count === indexFingerprint.count && now.latestUpdatedAt === indexFingerprint.latestUpdatedAt) {
      const index = getLocalVectorSearch();
      index.markCurrent();
      const count = index.getScarCount();
      return { success: true, unchanged: true, previous_scar_count: count, new_scar_count: count, elapsed_ms: Date.now() - startTime };
    }
  }
  return reloadIndex({ bypassDiskCache: false });
}

/**
 * Reload the index from the store — or, if the store cannot be read, keep
 * what is there (GIT-118). A failed load used to reinitialise the index and
 * overwrite the hooks' scar cache with [] and report success, so one failed
 * request emptied recall until the next successful load.
 */
async function reloadIndex(options: { bypassDiskCache: boolean }): Promise<CacheFlushResult> {
  const startTime = Date.now();
  const config = getConfig();

  if (config.resolvedSearchMode === "remote") {
    return {
      success: true,
      previous_scar_count: 0,
      new_scar_count: 0,
      elapsed_ms: Date.now() - startTime,
      error: "Remote search mode - no cache to flush",
    };
  }

  const previousCount = getLocalVectorSearch().getScarCount();

  try {
    const loaded = await loadScarsFromSupabase({ bypassDiskCache: options.bypassDiskCache });

    if (!loaded.ok) {
      // Keep the index and the hooks' cache. Only an EMPTY index takes the
      // stale disk copy: it has nothing better to lose.
      if (previousCount === 0 && loaded.scars.length > 0) {
        await reinitializeLocalSearch(loaded.scars, undefined, loaded.latestUpdatedAt || undefined);
      }
      scheduleReloadRetry(loaded.error ?? "store unreachable");
      const kept = getLocalVectorSearch().getScarCount();
      console.error(`[cache] Reload failed (${loaded.error}); kept ${kept} scars, hook cache unchanged`);
      return {
        success: false,
        previous_scar_count: previousCount,
        new_scar_count: kept,
        elapsed_ms: Date.now() - startTime,
        error: loaded.error ?? "store unreachable",
      };
    }

    // Reinitialize the unified index
    await reinitializeLocalSearch(loaded.scars, undefined, loaded.latestUpdatedAt || undefined);
    indexFingerprint = loaded.fingerprint;

    // Update disk cache for hook processes too
    persistScarsForHooks(loaded.scars);
    clearReloadRetry();

    const newCount = getLocalVectorSearch().getScarCount();
    const elapsed = Date.now() - startTime;

    console.error(`[cache] Flushed and reloaded: ${previousCount} → ${newCount} scars in ${elapsed}ms`);

    return {
      success: true,
      previous_scar_count: previousCount,
      new_scar_count: newCount,
      elapsed_ms: elapsed,
    };
  } catch (error) {
    const elapsed = Date.now() - startTime;
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error("[cache] Flush failed:", errorMsg);
    scheduleReloadRetry(errorMsg);

    return {
      success: false,
      previous_scar_count: previousCount,
      new_scar_count: getLocalVectorSearch().getScarCount(),
      elapsed_ms: elapsed,
      error: errorMsg,
    };
  }
}

// ---------------------------------------------------------------------------
// GIT-118: retry a failed load with backoff (30 s, doubling, capped at 10 min)
// ---------------------------------------------------------------------------

const RELOAD_RETRY_BASE_MS = 30_000;
const RELOAD_RETRY_MAX_MS = 10 * 60_000;
let reloadRetryTimer: ReturnType<typeof setTimeout> | null = null;
let reloadRetryAttempt = 0;

function scheduleReloadRetry(reason: string): void {
  if (reloadRetryTimer) return; // one pending retry at a time
  const delay = Math.min(RELOAD_RETRY_BASE_MS * 2 ** reloadRetryAttempt, RELOAD_RETRY_MAX_MS);
  reloadRetryAttempt++;
  console.error(`[startup] Index reload failed (${reason}); retry ${reloadRetryAttempt} in ${Math.round(delay / 1000)} s`);
  reloadRetryTimer = setTimeout(() => {
    reloadRetryTimer = null;
    reloadIndex({ bypassDiskCache: false })
      .then((r) => {
        if (r.success) startupCompleted.set(UNIFIED_KEY, true);
      })
      .catch(() => { /* reloadIndex reschedules itself */ });
  }, delay);
  reloadRetryTimer.unref?.();
}

function clearReloadRetry(): void {
  if (reloadRetryTimer) clearTimeout(reloadRetryTimer);
  reloadRetryTimer = null;
  reloadRetryAttempt = 0;
}

/** For tests and health. */
export function getReloadRetryState(): { pending: boolean; attempt: number } {
  return { pending: reloadRetryTimer !== null, attempt: reloadRetryAttempt };
}

/** For tests. */
export function resetReloadRetry(): void {
  clearReloadRetry();
}

/**
 * Check if cache needs refresh based on TTL or staleness
 * Returns true if a refresh is recommended
 */
export async function shouldRefreshCache(_project?: Project): Promise<boolean> {
  const config = getConfig();

  if (!config.staleCheckEnabled) {
    return false;
  }

  if (config.resolvedSearchMode === "remote") {
    return false;
  }

  const metadata = getCacheMetadata();
  if (!metadata) {
    return true; // Not initialized
  }

  return metadata.isStale;
}

/**
 * Auto-refresh cache if stale (call periodically or before critical operations)
 */
export async function autoRefreshIfStale(_project?: Project): Promise<boolean> {
  const needsRefresh = await shouldRefreshCache();

  if (needsRefresh) {
    console.error("[cache] Auto-refreshing stale cache...");
    const result = await flushCache();
    return result.success;
  }

  return false; // No refresh needed
}

// ============================================================================
// BACKGROUND INITIALIZATION (non-blocking startup)
// ============================================================================

/**
 * Start background initialization of local vector search
 *
 * This allows the server to start immediately while scars load in the background.
 * First few queries will use Supabase fallback until cache is ready.
 */
export function startBackgroundInit(_project?: Project): void {
  const config = getConfig();

  if (!shouldUseLocalSearch()) {
    console.error("[startup] Remote search mode, skipping background init");
    return;
  }

  console.error("[startup] Starting background initialization (unified cross-project cache)...");

  // Initialize in background (don't await)
  initializeGitMem()
    .then((result) => {
      if (result.success) {
        console.error(`[startup] Background init complete: ${result.scar_count} scars loaded in ${result.elapsed_ms}ms`);
      } else {
        console.warn(`[startup] Background init failed: ${result.error}`);
      }
    })
    .catch((error) => {
      console.error("[startup] Background init error:", error);
    });

  // Start periodic refresh if configured
  if (config.staleCheckEnabled && config.cacheTtlMinutes > 0) {
    startPeriodicRefresh(config.cacheTtlMinutes);
  }
}

/**
 * Start periodic cache refresh
 *
 * Asks the store every TTL period whether anything changed, and loads what did.
 * The timer never keeps the process alive: a server whose client has gone exits.
 */
export function startPeriodicRefresh(intervalMinutes: number): void {
  // Clear any existing interval
  if (backgroundRefreshInterval) {
    clearInterval(backgroundRefreshInterval);
  }

  const intervalMs = intervalMinutes * 60 * 1000;
  console.error(`[startup] Starting periodic refresh every ${intervalMinutes} minutes`);

  backgroundRefreshInterval = setInterval(async () => {
    console.error("[startup] Periodic refresh triggered...");
    try {
      const result = await refreshIfChanged();
      if (result.success) {
        console.error(`[startup] Periodic refresh complete: ${result.new_scar_count} scars${result.unchanged ? ", store unchanged" : ""}`);
      } else {
        console.warn(`[startup] Periodic refresh failed: ${result.error}`);
      }
    } catch (error) {
      console.error("[startup] Periodic refresh error:", error);
    }
  }, intervalMs);
  backgroundRefreshInterval.unref?.();
}

/**
 * Stop periodic refresh (for cleanup)
 */
export function stopPeriodicRefresh(): void {
  if (backgroundRefreshInterval) {
    clearInterval(backgroundRefreshInterval);
    backgroundRefreshInterval = null;
    console.error("[startup] Periodic refresh stopped");
  }
}
