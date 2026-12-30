/**
 * search Tool
 *
 * Semantic search of institutional memory without action context.
 * Unlike recall (which is "I'm about to do X, warn me"), search is
 * pure exploration ("show me what we know about X").
 *
 * No side effects: no variant assignment, no session state mutation,
 * no surfaced scar tracking.
 *
 * Performance target: 500ms
 */

import * as supabase from "../services/supabase-client.js";
import { localScarSearch, isLocalSearchReady } from "../services/local-vector-search.js";
import { hasSupabase, getTableName } from "../services/tier.js";
import { getProject } from "../services/session-state.js";
import { getStorage } from "../services/storage.js";
import { isStarterLearning } from "../services/gitmem-dir.js";
import { searchDecisions, searchRetiredLearnings } from "../services/decision-store.js";
import { describeRetirement, shortId } from "../services/record-lifecycle.js";
import {
  Timer,
  recordMetrics,
  buildPerformanceData,
  buildComponentPerformance,
} from "../services/metrics.js";
import { v4 as uuidv4 } from "uuid";
import { wrapDisplay, truncate, SEV, TYPE, productLine, dimText, CITATION_LINE } from "../services/display-protocol.js";
import type { Project, PerformanceBreakdown, PerformanceData } from "../types/index.js";

// --- Types ---

export type LearningType = "scar" | "win" | "pattern" | "anti_pattern";
export type ScarSeverity = "critical" | "high" | "medium" | "low";

export interface SearchParams {
  query: string;
  match_count?: number;
  project?: Project;
  severity?: ScarSeverity;
  learning_type?: LearningType;
  /** false leaves out the starter scars init --starters adds (OD-684). */
  include_starters?: boolean;
}

export interface SearchResultEntry {
  id: string;
  title: string;
  learning_type: string;
  severity: string;
  description: string;
  counter_arguments?: string[];
  similarity: number;
  source_linear_issue?: string;
  is_starter?: boolean;
  /** GIT-147: what retired this record. Absent on current ones. */
  retired?: string;
  /** GIT-147: what later decisions changed in this one. */
  amended?: string[];
}

export interface SearchResult {
  query: string;
  project: Project;
  match_count: number;
  results: SearchResultEntry[];
  total_found: number;
  filters_applied: {
    severity?: string;
    learning_type?: string;
  };
  display?: string;
  performance: PerformanceData;
}

// --- Display Formatting ---

function buildSearchDisplay(
  results: SearchResultEntry[],
  total_found: number,
  query: string,
  filters: SearchResult["filters_applied"],
  warning = ""
): string {
  const lines: string[] = [];
  lines.push(productLine("search", `${total_found} results · "${truncate(query, 60)}"`));
  const fp: string[] = [];
  if (filters.severity) fp.push(`severity=${filters.severity}`);
  if (filters.learning_type) fp.push(`type=${filters.learning_type}`);
  if (fp.length > 0) lines.push(`Filters: ${fp.join(", ")}`);
  lines.push("");

  // Citation protocol — provenance enforcement for any downstream claims
  // Placed BEFORE results so agents see it before processing results
  if (results.length > 0) {
    lines.push(dimText(CITATION_LINE));
    lines.push("");
  }

  if (results.length === 0) {
    lines.push("No results found.");
    if (warning) lines.push(warning);
    return wrapDisplay(lines.join("\n"));
  }
  let section = "";
  for (const r of results) {
    const heading = r.learning_type === "decision" ? "Decisions" : r.retired ? "Retired, not shown by recall" : "";
    if (heading !== section) {
      section = heading;
      if (lines[lines.length - 1] !== "") lines.push("");
      lines.push(dimText(heading));
    }
    const te = TYPE[r.learning_type] || "·";
    const se = r.learning_type === "decision" ? "[d]" : SEV[r.severity] || "[?]";
    const t = truncate(r.title, 50);
    const sim = `(${r.similarity.toFixed(2)})`;
    const issue = r.source_linear_issue ? `  ${r.source_linear_issue}` : "";
    // Confidence tier: marginal matches (< 0.55) get flagged
    const conf = r.similarity < 0.55 ? ` ${dimText("[low confidence]")}` : "";
    lines.push(`${te} ${se} ${t.padEnd(52)} ${sim}${issue}${conf}`);
    const starterTag = r.is_starter ? ` ${dimText("[starter]")}` : "";
    lines.push(`   ${truncate(r.description, 72)}  id:${r.id.slice(0, 8)}${starterTag}`);
    if (r.retired) lines.push(`   [${r.retired}]`);
    for (const change of r.amended ?? []) lines.push(`   Changed by ${change}`);
  }
  lines.push("");
  lines.push(`${total_found} results found`);
  if (warning) lines.push(warning);

  return wrapDisplay(lines.join("\n"));
}

// --- Implementation ---

/**
 * Decisions, then retired learnings (GIT-147). Listed after the current
 * learnings instead of ranked among them: these are matched on words, and that
 * score cannot be compared with the learnings' one. A failure here costs these
 * results, not the search, and the answer says so.
 */
async function searchOtherRecords(
  query: string,
  k: number,
  filters: SearchResult["filters_applied"]
): Promise<{ entries: SearchResultEntry[]; warning: string }> {
  try {
    const [decisions, learnings] = await Promise.all([
      // Decisions have neither a severity nor a learning type.
      filters.severity || filters.learning_type ? [] : searchDecisions(query, k),
      searchRetiredLearnings(query, k, filters),
    ]);
    return {
      entries: [
        ...decisions.map((d) => ({
          id: d.id,
          title: d.title,
          learning_type: "decision",
          severity: "",
          description: d.decision,
          counter_arguments: [],
          similarity: d.similarity,
          source_linear_issue: d.linear_issue ?? undefined,
          ...(d.retirement && { retired: describeRetirement(d.retirement) }),
          ...(d.amendments && { amended: d.amendments.map((a) => `${shortId(a.by)}: ${a.what_changed}`) }),
        })),
        ...learnings.map((l) => ({
          id: l.id,
          title: l.title,
          learning_type: l.learning_type || "scar",
          severity: l.severity || "medium",
          description: l.description || "",
          counter_arguments: [],
          similarity: l.similarity,
          source_linear_issue: l.source_linear_issue ?? undefined,
          retired: describeRetirement(l.retirement!),
        })),
      ],
      warning: "",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[search] Decisions and retired records could not be searched:", message);
    return { entries: [], warning: `Decisions and retired records could NOT be searched: ${message}` };
  }
}

interface RawScarResult {
  id: string;
  title: string;
  description: string;
  severity: string;
  learning_type?: string;
  counter_arguments?: string[];
  source_linear_issue?: string;
  similarity?: number;
}

export async function search(params: SearchParams): Promise<SearchResult> {
  const timer = new Timer();
  const metricsId = uuidv4();

  const query = params.query;
  const project: Project = params.project || getProject() as Project || "default";
  const matchCount = params.match_count || 5;
  const severityFilter = params.severity;
  const typeFilter = params.learning_type;
  const excludeStarters = params.include_starters === false;

  // Fetch extra results when post-filtering, to ensure enough after trim
  const fetchCount = (severityFilter || typeFilter || excludeStarters) ? matchCount * 3 : matchCount;

  // FREE TIER: local keyword search
  if (!hasSupabase()) {
    try {
      const storage = getStorage();
      const rawResults = await storage.search(query, fetchCount, { excludeStarters });

      let filtered: SearchResultEntry[] = rawResults.map(r => ({
        id: r.id,
        title: r.title,
        learning_type: r.learning_type || "scar",
        severity: r.severity || "medium",
        description: r.description || "",
        counter_arguments: r.counter_arguments || [],
        similarity: r.similarity || 0,
        is_starter: r.is_starter || undefined,
      }));

      if (severityFilter) {
        filtered = filtered.filter(r => r.severity === severityFilter);
      }
      if (typeFilter) {
        filtered = filtered.filter(r => r.learning_type === typeFilter);
      }

      const filtersApplied = { severity: severityFilter, learning_type: typeFilter };
      const others = await searchOtherRecords(query, matchCount, filtersApplied);
      filtered = [...filtered.slice(0, matchCount), ...others.entries];
      const latencyMs = timer.stop();

      return {
        query,
        project,
        match_count: matchCount,
        results: filtered,
        total_found: filtered.length,
        filters_applied: filtersApplied,
        display: buildSearchDisplay(filtered, filtered.length, query, filtersApplied, others.warning),
        performance: buildPerformanceData("search", latencyMs, filtered.length, {
          search_mode: "local",
        }),
      };
    } catch (error) {
      const latencyMs = timer.stop();
      return {
        query,
        project,
        match_count: matchCount,
        results: [],
        total_found: 0,
        filters_applied: {},
        display: buildSearchDisplay([], 0, query, {}),
        performance: buildPerformanceData("search", latencyMs, 0),
      };
    }
  }

  // PRO/DEV TIER: vector search
  if (!supabase.isConfigured()) {
    const latencyMs = timer.stop();
    return {
      query,
      project,
      match_count: matchCount,
      results: [],
      total_found: 0,
      filters_applied: {},
      display: buildSearchDisplay([], 0, query, {}),
      performance: buildPerformanceData("search", latencyMs, 0),
    };
  }

  try {
    let rawResults: RawScarResult[] = [];
    let search_mode: "local" | "remote" = "remote";
    let network_call = true;
    let cache_hit = false;
    let cache_age_ms: number | undefined;

    const filtersAppliedFinal = { severity: severityFilter, learning_type: typeFilter };
    const othersPending = searchOtherRecords(query, matchCount, filtersAppliedFinal);
    const searchTimer = new Timer();

    if (isLocalSearchReady(project)) {
      search_mode = "local";
      cache_hit = true;
      network_call = false;

      const localResults = await localScarSearch(query, fetchCount, project, { excludeStarters });
      rawResults = localResults.map(r => ({
        id: r.id,
        title: r.title,
        learning_type: r.learning_type,
        description: r.description,
        severity: r.severity,
        counter_arguments: r.counter_arguments,
        similarity: r.similarity,
      }));
    } else {
      search_mode = "remote";
      const supabaseResult = await supabase.cachedScarSearch<RawScarResult>(
        query, fetchCount, project
      );
      rawResults = supabaseResult.results.filter(r => !(excludeStarters && isStarterLearning(r)));
      cache_hit = supabaseResult.cache_hit;
      cache_age_ms = supabaseResult.cache_age_ms;
    }

    const searchLatencyMs = searchTimer.stop();

    // Post-filter by severity and learning_type
    let filtered = rawResults;
    if (severityFilter) {
      filtered = filtered.filter(r => r.severity === severityFilter);
    }
    if (typeFilter) {
      filtered = filtered.filter(r => r.learning_type === typeFilter);
    }
    filtered = filtered.slice(0, matchCount);

    // Map to result entries
    const learnings: SearchResultEntry[] = filtered.map(r => ({
      id: r.id,
      title: r.title,
      learning_type: r.learning_type || "scar",
      severity: r.severity || "medium",
      description: r.description || "",
      counter_arguments: r.counter_arguments || [],
      similarity: r.similarity || 0,
      source_linear_issue: r.source_linear_issue,
    }));
    const others = await othersPending;
    const results = [...learnings, ...others.entries];

    const latencyMs = timer.stop();
    const breakdown: PerformanceBreakdown = {
      scar_search: buildComponentPerformance(
        searchLatencyMs,
        search_mode === "local" ? "local_cache" : "supabase",
        network_call,
        network_call ? "miss" : "hit"
      ),
    };

    const perfData = buildPerformanceData("search", latencyMs, results.length, {
      memoriesSurfaced: learnings.map(r => r.id),
      similarityScores: learnings.map(r => r.similarity),
      cache_hit,
      cache_age_ms,
      search_mode,
      breakdown,
    });

    // Record metrics (fire and forget)
    recordMetrics({
      id: metricsId,
      tool_name: "search",
      query_text: query,
      tables_searched: search_mode === "local" ? [] : [getTableName("learnings")],
      latency_ms: latencyMs,
      result_count: results.length,
      similarity_scores: learnings.map(r => r.similarity),
      phase_tag: "ad_hoc",
      memories_surfaced: learnings.map(r => r.id),
      metadata: { project, match_count: matchCount, search_mode, severityFilter, typeFilter },
    }).catch(() => {});

    return {
      query,
      project,
      match_count: matchCount,
      results,
      total_found: results.length,
      filters_applied: filtersAppliedFinal,
      display: buildSearchDisplay(results, results.length, query, filtersAppliedFinal, others.warning),
      performance: perfData,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[search] Search failed:", message);
    const latencyMs = timer.stop();
    return {
      query,
      project,
      match_count: matchCount,
      results: [],
      total_found: 0,
      filters_applied: {},
      display: buildSearchDisplay([], 0, query, {}),
      performance: buildPerformanceData("search", latencyMs, 0),
    };
  }
}
