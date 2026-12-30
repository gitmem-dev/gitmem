/**
 * Supabase Client
 *
 * Talks to Supabase over PostgREST only. GIT-97: every path here must work on
 * a Supabase project provisioned from schema/setup.sql and nothing else. The
 * package ships no edge function for data access, so none may be assumed.
 *
 * Integrates with CacheService for performance.
 */

import type {
  Project,
  SupabaseListOptions,
  SupabaseSearchOptions,
} from "../types/index.js";
import { getCache } from "./cache.js";
import { getTableName, getTablePrefix } from "./tier.js";

// --- PostgREST Input Sanitization ---

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate that a value is a UUID. Used to prevent injection in `in.(...)` filters
 * where array elements are joined with commas.
 */
function isValidUUID(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Build a safe PostgREST `in.(...)` filter from an array of UUIDs.
 * Rejects any non-UUID values to prevent filter injection via comma-splitting.
 */
export function safeInFilter(ids: string[]): string {
  const valid = ids.filter(id => isValidUUID(id));
  if (valid.length !== ids.length) {
    console.warn(`[supabase-client] safeInFilter rejected ${ids.length - valid.length} non-UUID values`);
  }
  if (valid.length === 0) return "in.()";
  return `in.(${valid.join(",")})`;
}

/**
 * Escape PostgREST special characters in a value used within filter expressions.
 * Prevents injection via characters that have structural meaning in PostgREST syntax:
 * parentheses (group operators), commas (value separators), dots (operator delimiters).
 */
export function escapePostgRESTValue(value: string): string {
  // Reject null bytes
  if (value.includes("\0")) {
    throw new Error("PostgREST value must not contain null bytes");
  }
  // For ilike patterns, escape structural PostgREST chars that could break OR groups
  // PostgREST uses ( ) , as structural delimiters in or=() expressions
  return value.replace(/[(),]/g, "");
}

// Configuration from environment, with config.json fallback for Pro tier
import { getProConfig } from "./license.js";
import { isPermissionDenied, permissionAdvice } from "./store-permission.js";

const _proConfig = getProConfig();
const SUPABASE_URL = _proConfig.supabaseUrl;
const SUPABASE_KEY = _proConfig.supabaseKey;

// Direct REST API base URL
const SUPABASE_REST_URL = SUPABASE_URL ? `${SUPABASE_URL}/rest/v1` : "";

/**
 * Check if Supabase is configured
 */
export function isConfigured(): boolean {
  return !!(SUPABASE_URL && SUPABASE_KEY);
}

let permissionAdviceLogged = false;

/** What to do about a "permission denied" from the configured store (GIT-133). */
export function getStorePermissionAdvice(): string {
  return permissionAdvice(SUPABASE_KEY);
}

/**
 * The error for a refused store request. The first "permission denied" also
 * logs what to do about it: every later request fails for the same reason.
 */
function storeError(kind: string, status: number, body: string): Error {
  if (isPermissionDenied(body) && !permissionAdviceLogged) {
    permissionAdviceLogged = true;
    console.error(`[gitmem] Permission denied by Supabase: ${getStorePermissionAdvice()}.`);
  }
  return new Error(`Supabase ${kind} error: ${status} - ${body.slice(0, 200)}`);
}

const OPERATOR_RE = new RegExp(
  "^(?:not\\.)?(?:" +
    "(?:eq|neq|gt|gte|lt|lte|like|ilike|match|imatch|isdistinct|cs|cd|ov|sl|sr|nxl|nxr|adj)\\." +
    "|is\\.(?:null|not_null|true|false|unknown)$" +
    "|in\\.\\(" +
    "|(?:fts|plfts|phfts|wfts)(?:\\(\\w+\\))?\\." +
    ")"
);

/**
 * The filter for directQuery and its relatives, whose callers pass either
 * PostgREST syntax ("gte.2026-01-01") or a plain value to equal. A dot alone
 * does not make it syntax: a project can be called "my.app".
 */
function toFilter(key: string, value: string): string {
  if (/^(?:not\.)?(?:or|and)$/.test(key)) return value;
  return OPERATOR_RE.test(value) ? value : `eq.${value}`;
}

/**
 * Build a PostgREST equality filter.
 *
 * Always emits an explicit `eq.` / `is.` operator. Callers of listRecords pass
 * data, never operators, so nothing is guessed here.
 */
function toEqualityFilter(value: unknown): string {
  if (value === null || value === undefined) return "is.null";
  if (typeof value === "boolean") return `is.${value}`;
  return `eq.${String(value)}`;
}

/**
 * List records from a table with optional equality filters.
 *
 * GIT-97: previously routed through the ww-mcp edge function, which exists only
 * on nTEG's Supabase project and 404s on every customer-owned one.
 */
export async function listRecords<T = unknown>(
  options: SupabaseListOptions
): Promise<T[]> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured - check SUPABASE_URL and SUPABASE_KEY/SUPABASE_SERVICE_ROLE_KEY");
  }

  const { table, columns, filters, limit = 50, orderBy } = options;

  const url = new URL(`${SUPABASE_REST_URL}/${table}`);
  url.searchParams.set("select", columns || "*");

  for (const [key, value] of Object.entries(filters ?? {})) {
    url.searchParams.set(key, toEqualityFilter(value));
  }

  if (orderBy) {
    url.searchParams.set("order", `${orderBy.column}.${orderBy.ascending ? "asc" : "desc"}`);
  }

  url.searchParams.set("limit", String(limit));

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      "Accept-Profile": "public",
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    const text = await response.text();
    throw storeError("REST", response.status, text);
  }

  const rows = (await response.json()) as T[];
  return rows || [];
}

/**
 * Get a single record by ID
 */
export async function getRecord<T = unknown>(
  table: string,
  id: string
): Promise<T | null> {
  const rows = await listRecords<T>({ table, filters: { id }, limit: 1 });
  return rows[0] ?? null;
}

/**
 * Upsert (insert or update) a record.
 *
 * Kept for API compatibility; delegates to directUpsert. Embeddings are
 * generated client-side by the callers that need them (see embedding.ts).
 */
export async function upsertRecord<T = unknown>(
  table: string,
  data: Record<string, unknown>
): Promise<T> {
  return directUpsert<T>(table, data);
}

// ============================================================================
// DIRECT SUPABASE QUERIES
// ============================================================================

/**
 * Query Supabase REST API directly (bypasses ww-mcp)
 *
 * Used for bulk operations like loading all scars with embeddings.
 * ww-mcp doesn't return embeddings by default to avoid bloated responses,
 * but for local vector search we need them.
 */
export async function directQuery<T = unknown>(
  table: string,
  options: {
    select?: string;
    filters?: Record<string, string>;
    order?: string;
    limit?: number;
    offset?: number;
  } = {}
): Promise<T[]> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured");
  }

  const { select = "*", filters = {}, order, limit, offset } = options;

  // Build query URL
  const url = new URL(`${SUPABASE_REST_URL}/${table}`);
  url.searchParams.set("select", select);

  // Add filters (PostgREST syntax)
  for (const [key, value] of Object.entries(filters)) {
    const filterValue = toFilter(key, value);
    url.searchParams.set(key, filterValue);
  }

  // Add ordering
  if (order) {
    url.searchParams.set("order", order);
  }

  // Add limit
  if (limit) {
    url.searchParams.set("limit", String(limit));
  }
  if (offset) {
    url.searchParams.set("offset", String(offset));
  }

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "apikey": SUPABASE_KEY,
      "Authorization": `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      "Prefer": "return=representation",
      "Accept-Profile": "public",  // Required: explicitly use public schema
    },
  });

  if (!response.ok) {
    const text = await response.text();
    throw storeError("REST", response.status, text);
  }

  return response.json() as Promise<T[]>;
}

/**
 * Paginated fetch — retrieves ALL matching rows using PostgREST Range headers.
 * Use instead of directQuery when the result set may exceed a single page.
 *
 * @param pageSize  Rows per request (default 1000)
 * @param maxRows   Safety cap to prevent runaway queries (default 10000)
 */
export async function directQueryAll<T = unknown>(
  table: string,
  options: {
    select?: string;
    filters?: Record<string, string>;
    order?: string;
  } = {},
  pageSize: number = 1000,
  maxRows: number = 10000
): Promise<T[]> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured");
  }

  const { select = "*", filters = {}, order } = options;
  const allRows: T[] = [];
  let offset = 0;

  while (offset < maxRows) {
    const url = new URL(`${SUPABASE_REST_URL}/${table}`);
    url.searchParams.set("select", select);

    for (const [key, value] of Object.entries(filters)) {
      const filterValue = toFilter(key, value);
      url.searchParams.set(key, filterValue);
    }

    if (order) {
      url.searchParams.set("order", order);
    }

    const rangeEnd = offset + pageSize - 1;

    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        "Range": `${offset}-${rangeEnd}`,
        "Range-Unit": "items",
        "Prefer": "count=exact",
        "Accept-Profile": "public",
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw storeError("REST", response.status, text);
    }

    const rows = await response.json() as T[];
    allRows.push(...rows);

    // Check Content-Range header: "0-999/1234" or "*/0" for empty
    const contentRange = response.headers.get("content-range");
    if (!contentRange || rows.length < pageSize) {
      break; // No more rows or last page
    }

    const match = contentRange.match(/\/(\d+)/);
    if (match) {
      const total = parseInt(match[1]);
      if (offset + pageSize >= total) break;
    }

    offset += pageSize;
  }

  return allRows;
}

/**
 * Knowledge triple from knowledge_triples table
 */
export interface KnowledgeTriple {
  subject: string;
  predicate: string;
  object: string;
  event_time: string;
  decay_weight: number;
  half_life_days: number;
  decay_floor: number;
  source_id: string;
}

/**
 * Fetch related knowledge triples for a set of scar IDs
 *
 * Queries knowledge_triples table where source_id matches any of the provided scar IDs.
 * Returns triples grouped by source_id for easy attachment to scars.
 */
export async function fetchRelatedTriples(
  scarIds: string[]
): Promise<Map<string, KnowledgeTriple[]>> {
  const result = new Map<string, KnowledgeTriple[]>();

  if (scarIds.length === 0 || !isConfigured()) {
    return result;
  }

  try {
    const triples = await directQuery<KnowledgeTriple>("knowledge_triples", {
      select: "subject,predicate,object,event_time,decay_weight,half_life_days,decay_floor,source_id",
      filters: {
        source_id: safeInFilter(scarIds),
      },
    });

    for (const triple of triples) {
      const existing = result.get(triple.source_id) || [];
      existing.push(triple);
      result.set(triple.source_id, existing);
    }
  } catch (error) {
    console.error("[fetchRelatedTriples] Failed:", error instanceof Error ? error.message : error);
  }

  return result;
}

/**
 * Upsert a record directly to Supabase REST API (bypasses ww-mcp)
 *
 * Used for tests where ww-mcp authentication is problematic.
 * Uses Supabase REST API's upsert capability with Prefer: resolution=merge-duplicates.
 */
export async function directUpsert<T = unknown>(
  table: string,
  data: Record<string, unknown>
): Promise<T> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured");
  }

  const url = `${SUPABASE_REST_URL}/${table}`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "apikey": SUPABASE_KEY,
      "Authorization": `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      "Prefer": "return=representation,resolution=merge-duplicates",
      "Content-Profile": "public",  // Schema for write operations
    },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const text = await response.text();
    throw storeError("upsert", response.status, text);
  }

  const result = await response.json() as T[];

  // Validate that write actually happened
  // Supabase can return 200 OK with empty array [] when:
  // - RLS policy blocks the write
  // - Constraint violation handled gracefully
  // - Database trigger cancels the insert
  // - Schema mismatch
  if (!result || result.length === 0) {
    throw new Error(
      `Supabase upsert returned empty result for table '${table}'. ` +
      `This usually means the write was silently blocked. ` +
      `Check: (1) RLS policies on ${table}, (2) NOT NULL constraints, (3) database triggers, (4) correct schema`
    );
  }

  return result[0] as T;
}

/**
 * Patch (partial update) existing records in Supabase REST API.
 *
 * Uses HTTP PATCH for true partial updates — only the provided fields are
 * modified.  Unlike directUpsert (POST + merge-duplicates), this does NOT
 * try to INSERT first, so NOT NULL columns that aren't changing can be
 * omitted from `data`.
 *
 * @param table   Target table name
 * @param filters PostgREST filter to identify the row(s) to update
 * @param data    Fields to update (partial — omitted columns stay unchanged)
 */
/**
 * GIT-119: what a PATCH changed. PostgREST answers 200 with [] when the filter
 * matched nothing (a wrong id, a row not created yet, RLS), so a PATCH that
 * returns is not evidence of a write: `count` is. All callers treat 0 as not
 * durable.
 */
export interface PatchResult<T = unknown> {
  count: number;
  rows: T[];
}

export async function directPatch<T = unknown>(
  table: string,
  filters: Record<string, string>,
  data: Record<string, unknown>,
  /** Columns to answer with. Without it whole rows come back, embeddings included. */
  select?: string
): Promise<PatchResult<T>> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured");
  }

  const url = new URL(`${SUPABASE_REST_URL}/${table}`);

  // Apply filters (same logic as directQuery)
  for (const [key, value] of Object.entries(filters)) {
    const filterValue = toFilter(key, value);
    url.searchParams.set(key, filterValue);
  }
  if (select) url.searchParams.set("select", select);

  const response = await fetch(url.toString(), {
    method: "PATCH",
    headers: {
      "apikey": SUPABASE_KEY,
      "Authorization": `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      "Prefer": "return=representation",
      "Content-Profile": "public",
    },
    body: JSON.stringify(data),
  });

  if (!response.ok) {
    const text = await response.text();
    throw storeError("patch", response.status, text);
  }

  const rows = ((await response.json()) as T[]) || [];
  return { count: Array.isArray(rows) ? rows.length : 0, rows: Array.isArray(rows) ? rows : [] };
}

/**
 * Load all learnings with embeddings directly from Supabase
 *
 * This bypasses ww-mcp because we need the embedding vectors for local search.
 * Returns learnings (scars, patterns, wins, anti-patterns) with full embedding data.
 *
 * NOTE: Changed from "scars only" to "all learning types"
 */
/**
 * The learnings the local index is built from. The bulk load, the fingerprint,
 * the delta manifest and the delta fetch MUST all use these, or they describe
 * different sets (GIT-98).
 */
const INDEXED_LEARNING_FILTERS: Record<string, string> = {
  learning_type: "in.(scar,pattern,win,anti_pattern)",
  is_active: "eq.true",
};
const INDEXED_LEARNING_COLUMNS =
  "id,title,description,severity,counter_arguments,applies_when,source_linear_issue,project,embedding,updated_at,learning_type,decay_multiplier";

export async function loadScarsWithEmbeddings<T = unknown>(
  project?: string,
  limit = 500
): Promise<T[]> {
  console.error(`[supabase-direct] Loading learnings with embeddings${project ? ` for project: ${project}` : " (all projects)"}`);
  const startTime = Date.now();

  try {
    const filters: Record<string, string> = { ...INDEXED_LEARNING_FILTERS };
    if (project) {
      filters.project = project;
    }

    const learnings = await directQuery<T>(getTableName("learnings"), {
      select: INDEXED_LEARNING_COLUMNS,
      filters,
      order: "updated_at.desc",
      limit,
    });

    const elapsed = Date.now() - startTime;
    console.error(`[supabase-direct] Loaded ${learnings.length} learnings in ${elapsed}ms`);

    return learnings;
  } catch (error) {
    console.error("[supabase-direct] Failed to load learnings:", error);
    throw error;
  }
}

/**
 * Delta manifest (GIT-98): the id and updated_at of every row the bulk load
 * would return — same filters, order and limit — and nothing else. About 70
 * bytes a row, versus ~20 KB a row with its 1536-dim embedding.
 */
export async function loadLearningsManifest(limit = 500): Promise<Array<{ id: string; updated_at: string | null }>> {
  return directQuery<{ id: string; updated_at: string | null }>(getTableName("learnings"), {
    select: "id,updated_at",
    filters: { ...INDEXED_LEARNING_FILTERS },
    order: "updated_at.desc",
    limit,
  });
}

/** Ids per delta request. A UUID is 36 characters, so this keeps URLs near 4 KB. */
const DELTA_FETCH_CHUNK = 100;

/**
 * Delta fetch (GIT-98): full rows, embedding included, for the given ids only.
 * The indexed-learning filters still apply, so a row deactivated since the
 * manifest was read is simply absent.
 */
export async function loadLearningsByIds<T = unknown>(ids: string[]): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += DELTA_FETCH_CHUNK) {
    const chunk = ids.slice(i, i + DELTA_FETCH_CHUNK);
    rows.push(...await directQuery<T>(getTableName("learnings"), {
      select: INDEXED_LEARNING_COLUMNS,
      filters: { ...INDEXED_LEARNING_FILTERS, id: `in.(${chunk.join(",")})` },
    }));
  }
  return rows;
}

/**
 * Cheap fingerprint of the learnings the local index is built from (GIT-98).
 *
 * One request, one row: `Prefer: count=exact` puts the total in Content-Range
 * ("0-0/273") and the single row carries the newest updated_at. A few hundred
 * bytes, versus megabytes for the bulk load it lets a warm start skip.
 *
 * The filters MUST stay identical to loadScarsWithEmbeddings, or the
 * fingerprint describes a different set from the one that was cached.
 *
 * Returns count -1 on any failure; callers treat that as "unknown", never as a match.
 */
export async function getLearningsFingerprint(): Promise<{ count: number; latestUpdatedAt: string | null }> {
  if (!isConfigured()) return { count: -1, latestUpdatedAt: null };

  try {
    const url = new URL(`${SUPABASE_REST_URL}/${getTableName("learnings")}`);
    url.searchParams.set("select", "updated_at");
    for (const [key, value] of Object.entries(INDEXED_LEARNING_FILTERS)) url.searchParams.set(key, value);
    url.searchParams.set("order", "updated_at.desc");
    url.searchParams.set("limit", "1");

    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        "Accept-Profile": "public",
        Prefer: "count=exact",
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.error(`[supabase-direct] Fingerprint request failed: ${response.status}`);
      return { count: -1, latestUpdatedAt: null };
    }

    // Content-Range: "0-0/273", or "*/0" for an empty set.
    const range = response.headers.get("content-range") || "";
    const total = Number(range.split("/")[1]);
    if (!Number.isInteger(total) || total < 0) {
      console.error(`[supabase-direct] Fingerprint: unparseable Content-Range "${range}"`);
      return { count: -1, latestUpdatedAt: null };
    }

    const rows = (await response.json()) as Array<{ updated_at?: string }>;
    return { count: total, latestUpdatedAt: rows[0]?.updated_at ?? null };
  } catch (error) {
    console.error("[supabase-direct] Fingerprint request error:", error instanceof Error ? error.message : error);
    return { count: -1, latestUpdatedAt: null };
  }
}

/** The configured Supabase URL, for keying per-store caches. Empty when unconfigured. */
export function getSupabaseUrl(): string {
  return SUPABASE_URL || "";
}

/**
 * Scar search with severity weighting
 *
 * Generates an embedding for the query, then calls the match_<table>_weighted
 * RPC function directly via PostgREST. No Edge Function required.
 */
export async function scarSearch<T = unknown>(
  query: string,
  matchCount = 5,
  project?: Project
): Promise<T[]> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured");
  }

  // Generate embedding for the query
  const { embed } = await import("./embedding.js");
  const embedding = await embed(query);

  if (!embedding) {
    console.error("[scar-search] No embedding provider configured — cannot run semantic search");
    return [];
  }

  const rows = await callScarSearchRpc<T & { id: string; learning_type?: string }>(embedding, matchCount);
  return (await withLearningColumns(rows)) as T[];
}

/**
 * GIT-114: which scar-search function this store has.
 *
 * setup.sql (every version a customer can have) defines gitmem_scar_search,
 * taking similarity_threshold. It does NOT define match_<table>_weighted —
 * GIT-93 renamed the call to that after surveying nTEG's store, which has it,
 * so every customer's cold-index recall got PGRST202.
 *
 * Order of preference:
 *   - default prefix: gitmem_scar_search (setup.sql), then
 *     match_gitmem_learnings_weighted for a store that predates or lacks it;
 *   - any other prefix: only match_<table>_weighted — gitmem_scar_search reads
 *     gitmem_learnings by name and would search the wrong table.
 * The first function that exists is remembered for the process.
 */
interface ScarSearchRpc {
  name: string;
  thresholdParam: "similarity_threshold" | "match_threshold";
}

let resolvedScarSearchRpc: ScarSearchRpc | null = null;

/** For tests. */
export function resetScarSearchRpc(): void {
  resolvedScarSearchRpc = null;
}

function scarSearchCandidates(): ScarSearchRpc[] {
  const weighted: ScarSearchRpc = { name: `match_${getTableName("learnings")}_weighted`, thresholdParam: "match_threshold" };
  return getTablePrefix() === "gitmem_"
    ? [{ name: "gitmem_scar_search", thresholdParam: "similarity_threshold" }, weighted]
    : [weighted];
}

async function callScarSearchRpc<T>(embedding: number[], matchCount: number): Promise<T[]> {
  const candidates = resolvedScarSearchRpc ? [resolvedScarSearchRpc] : scarSearchCandidates();
  let lastError = "";
  for (const rpc of candidates) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${rpc.name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
      body: JSON.stringify({
        query_embedding: `[${embedding.join(",")}]`,
        match_count: matchCount,
        [rpc.thresholdParam]: 0.0,
        // project_filter is deliberately not sent. The primary path this falls
        // back from is the unified CROSS-PROJECT vector cache, so filtering here
        // would make the fallback return a narrower set than the path it stands
        // in for — a silent behaviour change on the cold-start calls.
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (response.ok) {
      resolvedScarSearchRpc = rpc;
      const rows = (await response.json()) as T[];
      return rows || [];
    }

    const text = await response.text();
    lastError = storeError("RPC", response.status, text).message;
    // PGRST202: no such function (with these parameters) — try the next name.
    // Anything else is a real failure of a function that exists.
    if (!(response.status === 404 && text.includes("PGRST202"))) break;
    console.error(`[scar-search] ${rpc.name} not on this store (PGRST202)`);
  }
  throw new Error(lastError);
}

/**
 * gitmem_scar_search returns id, title, description, severity, scar_type,
 * counter_arguments, decay_multiplier and similarity — not the fields recall
 * renders from (learning_type, applies_when, why_this_matters, …). Fetch them
 * for the returned ids in one request. If that request fails the rows are
 * still returned: recall renders what it has rather than losing the result.
 */
const RECALL_EXTRA_COLUMNS =
  "id,learning_type,problem_context,solution_approach,applies_when,domain,keywords,source_linear_issue,why_this_matters,action_protocol,self_check_criteria,project";

async function withLearningColumns<T extends { id: string; learning_type?: string }>(rows: T[]): Promise<T[]> {
  if (rows.length === 0 || rows.every((r) => r.learning_type !== undefined)) return rows;
  try {
    const extra = await directQuery<Record<string, unknown> & { id: string }>(getTableName("learnings"), {
      select: RECALL_EXTRA_COLUMNS,
      filters: { id: `in.(${rows.map((r) => r.id).join(",")})` },
    });
    const byId = new Map(extra.map((e) => [e.id, e]));
    return rows.map((r) => ({ ...(byId.get(r.id) ?? {}), ...r }));
  } catch (error) {
    console.error("[scar-search] Could not fetch recall columns for the matched scars (returning without them):",
      error instanceof Error ? error.message : error);
    return rows;
  }
}

/**
 * Scar search with caching
 *
 * Returns cached results if available, otherwise fetches and caches.
 */
export async function cachedScarSearch<T = unknown>(
  query: string,
  matchCount = 5,
  project: Project = "default"
): Promise<{ results: T[]; cache_hit: boolean; cache_age_ms?: number }> {
  const cache = getCache();

  const { data, cache_hit, cache_age_ms } = await cache.getOrFetchScarSearch<T[]>(
    query,
    project,
    matchCount,
    async () => scarSearch<T>(query, matchCount, project)
  );

  return { results: data, cache_hit, cache_age_ms };
}

/**
 * List records with caching for decisions
 */
export async function cachedListDecisions<T = unknown>(
  project: Project = "default",
  limit = 5
): Promise<{ data: T[]; cache_hit: boolean; cache_age_ms?: number }> {
  const cache = getCache();

  const { data, cache_hit, cache_age_ms } = await cache.getOrFetchDecisions<T[]>(
    project,
    limit,
    async () =>
      listRecords<T>({
        table: getTableName("decisions_lite"),
        columns: "id,title,decision,decision_date,project",
        filters: { project },
        limit,
        orderBy: { column: "created_at", ascending: false },
      })
  );

  return { data, cache_hit, cache_age_ms };
}

/**
 * List records with caching for wins
 */
export async function cachedListWins<T = unknown>(
  project: Project = "default",
  limit = 8,
  columns?: string
): Promise<{ data: T[]; cache_hit: boolean; cache_age_ms?: number }> {
  const cache = getCache();

  const { data, cache_hit, cache_age_ms } = await cache.getOrFetchWins<T[]>(
    project,
    limit,
    async () =>
      listRecords<T>({
        table: getTableName("learnings_lite"),
        columns,
        filters: {
          learning_type: "win",
          project,
          is_active: "eq.true",
        },
        limit,
        orderBy: { column: "created_at", ascending: false },
      })
  );

  return { data, cache_hit, cache_age_ms };
}

// ============================================================================
// STORAGE API
// ============================================================================

const TRANSCRIPT_BUCKET = "session-transcripts";

/**
 * Upload a file to Supabase Storage
 */
export async function uploadFile(
  bucket: string,
  path: string,
  content: string | Buffer,
  contentType = "application/json"
): Promise<{ path: string }> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured");
  }

  const storageUrl = `${SUPABASE_URL}/storage/v1/object/${bucket}/${path}`;

  const response = await fetch(storageUrl, {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      Authorization: `Bearer ${SUPABASE_KEY}`,
    },
    body: content,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Storage upload error: ${response.status} - ${text.slice(0, 200)}`);
  }

  return { path: `${bucket}/${path}` };
}

/**
 * Download a file from Supabase Storage
 */
export async function downloadFile(
  bucket: string,
  path: string
): Promise<string> {
  if (!isConfigured()) {
    throw new Error("Supabase not configured");
  }

  const storageUrl = `${SUPABASE_URL}/storage/v1/object/${bucket}/${path}`;

  const response = await fetch(storageUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${SUPABASE_KEY}`,
    },
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Storage download error: ${response.status} - ${text.slice(0, 200)}`);
  }

  return response.text();
}

/**
 * Save a session transcript to storage
 */
export async function saveTranscript(
  sessionId: string,
  transcript: string,
  metadata: {
    project?: string;
    agent?: string;
    format?: "json" | "markdown";
  } = {}
): Promise<{ transcript_path: string; size_bytes: number; patch_warning?: string }> {
  const { project = "default", agent = "unknown", format = "json" } = metadata;
  const date = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
  const extension = format === "markdown" ? "md" : "json";
  const path = `${project}/${agent}/${date}/${sessionId}.${extension}`;

  const contentType = format === "markdown" ? "text/markdown" : "application/json";
  const content = format === "json" ? transcript : transcript;

  await uploadFile(TRANSCRIPT_BUCKET, path, content, contentType);

  // Update the session record with transcript_path (direct REST API)
  let patch_warning: string | undefined;
  try {
    const patched = await directPatch(getTableName("sessions"),
      { id: sessionId },
      { transcript_path: path }
    );
    // GIT-119: 0 rows = no session row to update, not a success.
    if (patched.count === 0) throw new Error(`no session row ${sessionId} to update`);
  } catch (error) {
    // File is saved; session record update failed — warn, don't fail
    const msg = error instanceof Error ? error.message : String(error);
    console.error("Failed to update session with transcript_path:", msg);
    patch_warning = `Session record not updated with transcript_path: ${msg}`;
  }

  return {
    transcript_path: path,
    size_bytes: Buffer.byteLength(content, "utf8"),
    patch_warning,
  };
}

/**
 * Retrieve a session transcript from storage
 */
export async function getTranscript(
  sessionId: string
): Promise<{ transcript: string; path: string } | null> {
  // First, get the session to find transcript_path
  const session = await getRecord<{ transcript_path?: string }>(
    getTableName("sessions"),
    sessionId
  );

  if (!session?.transcript_path) {
    return null;
  }

  // Download the transcript
  const transcript = await downloadFile(TRANSCRIPT_BUCKET, session.transcript_path);

  return {
    transcript,
    path: session.transcript_path,
  };
}
