/**
 * GitMem Configuration Service
 *
 * Manages configuration for search mode (local vs remote),
 * cache settings, and Supabase detection.
 *
 * Environment Variables:
 * - GITMEM_SEARCH_MODE: "local" | "remote" | "auto" (default: "auto")
 * - GITMEM_CACHE_TTL_MINUTES: Minutes between checks for changes in the store, 1 to 10080 (default: 15)
 * - GITMEM_STALE_CHECK: "false" turns those checks off (default: "true")
 * - GITMEM_RECALL_WINS: "false" leaves wins out of recall and automatic context (default: "true")
 * - GITMEM_RECALL_STARTERS: "false" leaves the starter scars out of the same (default: "true")
 * - SUPABASE_URL: Supabase project URL, or SUPABASE_URL_FILE: a file that holds it
 *
 *
 */

import { getTier, hasSupabase, getTablePrefix } from "./tier.js";
import type { GitMemTier } from "./tier.js";
import { findSecretInEnv } from "./license.js";

export type SearchMode = "local" | "remote" | "auto";

export interface GitMemConfig {
  // Tier
  tier: GitMemTier;
  tablePrefix: string;

  // Search mode
  searchMode: SearchMode;
  resolvedSearchMode: "local" | "remote"; // After auto-detection

  // Cache settings
  cacheTtlMinutes: number;
  staleCheckEnabled: boolean;

  // Supabase detection
  supabaseUrl: string;
  isCloudSupabase: boolean;
  isOnPremSupabase: boolean;
}

// Private IP patterns for on-prem detection
const PRIVATE_IP_PATTERNS = [
  /^https?:\/\/localhost/,
  /^https?:\/\/127\./,
  /^https?:\/\/10\./,
  /^https?:\/\/172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^https?:\/\/192\.168\./,
  /^https?:\/\/\[::1\]/,
  /^https?:\/\/\[fe80:/,
];

// Cloud Supabase pattern
const CLOUD_SUPABASE_PATTERN = /\.supabase\.co/;

/**
 * Detect if URL points to cloud Supabase
 */
function isCloudSupabaseUrl(url: string): boolean {
  return CLOUD_SUPABASE_PATTERN.test(url);
}

/**
 * Detect if URL points to on-prem/local Supabase
 */
function isOnPremSupabaseUrl(url: string): boolean {
  return PRIVATE_IP_PATTERNS.some((pattern) => pattern.test(url));
}

/**
 * Resolve "auto" search mode based on Supabase URL
 */
function resolveSearchMode(mode: SearchMode, supabaseUrl: string): "local" | "remote" {
  if (mode === "local") return "local";
  if (mode === "remote") return "remote";

  // Auto-detect based on URL
  if (isCloudSupabaseUrl(supabaseUrl)) {
    // Cloud Supabase = use local search to reduce API calls and latency
    return "local";
  }

  if (isOnPremSupabaseUrl(supabaseUrl)) {
    // On-prem Supabase = query directly, it's fast and always fresh
    return "remote";
  }

  // Unknown URL pattern, default to local for safety
  // Never the value: it can come from a secret file.
  console.warn("[config] No *.supabase.co or private-network SUPABASE_URL in the environment, defaulting to local search");
  return "local";
}

const DEFAULT_CACHE_TTL_MINUTES = 15;
/** A week. Node's timers overflow above 35,791 minutes and then fire continuously. */
const MAX_CACHE_TTL_MINUTES = 7 * 24 * 60;

/** GITMEM_CACHE_TTL_MINUTES as a number a timer can use. Says so when it is not the value given. */
function readCacheTtlMinutes(): number {
  const raw = (process.env.GITMEM_CACHE_TTL_MINUTES || "").trim();
  if (!raw) return DEFAULT_CACHE_TTL_MINUTES;
  const given = parseInt(raw, 10);
  const minutes = Number.isNaN(given) ? DEFAULT_CACHE_TTL_MINUTES : Math.min(MAX_CACHE_TTL_MINUTES, Math.max(1, given));
  if (String(minutes) !== raw) {
    console.error(
      `[config] GITMEM_CACHE_TTL_MINUTES="${raw}" is not a whole number from 1 to ${MAX_CACHE_TTL_MINUTES}; using ${minutes}. ` +
      "To turn the periodic refresh off, set GITMEM_STALE_CHECK=false."
    );
  }
  return minutes;
}

/**
 * Learning types recall leaves out: wins, when GITMEM_RECALL_WINS=false or the
 * caller says so. search and log still show them.
 */
export function recallExcludedTypes(includeWins?: boolean): string[] {
  const include = includeWins ?? (process.env.GITMEM_RECALL_WINS || "").trim().toLowerCase() !== "false";
  return include ? [] : ["win"];
}

/**
 * Whether recall leaves out the starter scars `init --starters` adds: when
 * GITMEM_RECALL_STARTERS=false or the caller says so. search and log still show them.
 */
export function recallExcludesStarters(includeStarters?: boolean): boolean {
  return !(includeStarters ?? (process.env.GITMEM_RECALL_STARTERS || "").trim().toLowerCase() !== "false");
}

/**
 * Load configuration from environment
 */
export function loadConfig(): GitMemConfig {
  const tier = getTier();
  const tablePrefix = getTablePrefix();
  // Environment only: a URL that `activate` saved has never set the search mode, and
  // using it here would move private-network stores from local to remote search.
  const supabaseUrl = findSecretInEnv("SUPABASE_URL").value;
  const searchModeEnv = (process.env.GITMEM_SEARCH_MODE || "auto").toLowerCase() as SearchMode;
  const cacheTtlMinutes = readCacheTtlMinutes();
  const staleCheckEnabled = (process.env.GITMEM_STALE_CHECK || "").trim().toLowerCase() !== "false";

  // Validate search mode
  const searchMode: SearchMode = ["local", "remote", "auto"].includes(searchModeEnv)
    ? searchModeEnv
    : "auto";

  // Free tier: always local, no Supabase detection needed
  const isCloud = hasSupabase() ? isCloudSupabaseUrl(supabaseUrl) : false;
  const isOnPrem = hasSupabase() ? isOnPremSupabaseUrl(supabaseUrl) : false;
  const resolvedMode = hasSupabase() ? resolveSearchMode(searchMode, supabaseUrl) : "local";

  const config: GitMemConfig = {
    tier,
    tablePrefix,
    searchMode,
    resolvedSearchMode: resolvedMode,
    cacheTtlMinutes,
    staleCheckEnabled,
    supabaseUrl,
    isCloudSupabase: isCloud,
    isOnPremSupabase: isOnPrem,
  };

  console.error(`[config] Tier: ${tier} | Table prefix: ${tablePrefix}`);
  console.error(`[config] Search mode: ${searchMode} → ${resolvedMode}`);
  if (hasSupabase()) {
    console.error(`[config] Supabase: ${isCloud ? "cloud" : isOnPrem ? "on-prem" : "unknown"}`);
  }
  console.error(`[config] Cache TTL: ${cacheTtlMinutes} minutes, Stale check: ${staleCheckEnabled}`);

  return config;
}

// Singleton config instance
let configInstance: GitMemConfig | null = null;

/**
 * Get the configuration (loads once, caches)
 */
export function getConfig(): GitMemConfig {
  if (!configInstance) {
    configInstance = loadConfig();
  }
  return configInstance;
}

/**
 * Reload configuration (for testing or dynamic updates)
 */
export function reloadConfig(): GitMemConfig {
  configInstance = loadConfig();
  return configInstance;
}

/**
 * Check if local search should be used
 */
export function shouldUseLocalSearch(): boolean {
  return getConfig().resolvedSearchMode === "local";
}

/**
 * Check if remote search should be used
 */
export function shouldUseRemoteSearch(): boolean {
  return getConfig().resolvedSearchMode === "remote";
}
