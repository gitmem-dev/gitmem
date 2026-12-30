/**
 * log Tool
 *
 * Chronological listing of recent learnings, like `git log`.
 * Pure read-only operation with no side effects.
 *
 * Uses directQuery to Supabase REST API (no ww-mcp dependency).
 * Free tier reads from local .gitmem/ storage.
 *
 * Performance target: 500ms
 */

import * as supabase from "../services/supabase-client.js";
import { hasSupabase, getTableName } from "../services/tier.js";
import { getStorage } from "../services/storage.js";
import {
  Timer,
  recordMetrics,
  buildPerformanceData,
  buildComponentPerformance,
} from "../services/metrics.js";
import { randomUUID as uuidv4 } from "crypto";
import { formatTimestamp } from "../services/timezone.js";
import { wrapDisplay, relativeTime, truncate, SEV, TYPE, productLine, dimText } from "../services/display-protocol.js";
import { describeRetirement, getRetirements, shortId } from "../services/record-lifecycle.js";
import type { Project, PerformanceBreakdown, PerformanceData } from "../types/index.js";
import { resolveProject } from "../services/project.js";

// --- Types ---

export interface LogParams {
  limit?: number;
  /** Entries to skip, for the next page. */
  offset?: number;
  project?: Project;
  learning_type?: "scar" | "win" | "pattern" | "anti_pattern";
  severity?: "critical" | "high" | "medium" | "low";
  since?: number; // days to look back
}

export interface LogEntry {
  id: string;
  title: string;
  learning_type: string;
  severity: string;
  created_at: string;
  source_linear_issue?: string;
  project: string;
  persona_name?: string;
  /** GIT-147: what retired this decision. */
  retired?: string;
}

export interface LogResult {
  entries: LogEntry[];
  /** Entries on this page. */
  total: number;
  /** Offset of the next page. Absent on the last one. */
  next_offset?: number;
  /** Set when the store could not be read. No entries then says nothing about what is in it. */
  error?: string;
  filters: {
    project: string;
    learning_type?: string;
    severity?: string;
    since_days?: number;
    since_date?: string;
  };
  display?: string;
  performance: PerformanceData;
}

/** Supabase answers with at most 1,000 rows unless the project says otherwise, and one row is asked for beyond the page. */
const MAX_PAGE = 999;

/** An empty page would be read as the end of the log. */
function logFailed(error: unknown, project: string, latencyMs: number): LogResult {
  const message = error instanceof Error ? error.message : String(error);
  console.error("[log] Query failed:", message);
  return {
    entries: [],
    total: 0,
    error: message,
    filters: { project },
    display: wrapDisplay(`Could not read the log: ${message}`),
    performance: buildPerformanceData("log", latencyMs, 0),
  };
}

// --- Display Formatting ---

function buildLogDisplay(entries: LogEntry[], total: number, filters: LogResult["filters"], offset = 0, nextOffset?: number): string {
  const lines: string[] = [];
  lines.push(productLine("log", offset > 0 && total > 0 ? `${offset + 1}-${offset + total} · ${filters.project}` : `${total} most recent · ${filters.project}`));
  const fp: string[] = [];
  if (filters.learning_type) fp.push(`type=${filters.learning_type}`);
  if (filters.severity) fp.push(`severity=${filters.severity}`);
  if (filters.since_days) fp.push(`since ${filters.since_days}d`);
  if (fp.length > 0) lines.push(`Filters: ${fp.join(", ")}`);
  lines.push("");
  if (entries.length === 0) {
    lines.push(offset > 0 ? "No more entries." : "No entries found.");
    return wrapDisplay(lines.join("\n"));
  }
  for (const e of entries) {
    const te = TYPE[e.learning_type] || "·";
    const se = e.learning_type === "decision" ? "[d]" : (SEV[e.severity] || "[?]");
    const t = truncate(e.title, 50);
    const time = relativeTime(e.created_at);
    const issue = e.source_linear_issue ? `  ${e.source_linear_issue}` : "";
    lines.push(`${te} ${se} ${t.padEnd(52)} ${time.padStart(6)}  id:${shortId(e.id)}${issue}${e.retired ? `  [${e.retired}]` : ""}`);
  }
  lines.push("");
  const counts: Record<string, number> = {};
  for (const e of entries) {
    counts[e.learning_type] = (counts[e.learning_type] || 0) + 1;
  }
  const cp = Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, n]) => `${n} ${type}${n !== 1 ? "s" : ""}`);
  lines.push(`${total} total: ${cp.join(", ")}`);
  if (nextOffset) lines.push(dimText(`More: offset ${nextOffset}`));
  return wrapDisplay(lines.join("\n"));
}

// --- Implementation ---

export async function log(params: LogParams): Promise<LogResult> {
  const timer = new Timer();
  const metricsId = uuidv4();

  const limit = hasSupabase() ? Math.min(params.limit || 10, MAX_PAGE) : params.limit || 10;
  const offset = params.offset ?? 0;
  const project: Project = resolveProject(params.project);
  const typeFilter = params.learning_type;
  const severityFilter = params.severity;
  const sinceDays = params.since;

  // Compute since date if provided
  let sinceDate: string | undefined;
  if (sinceDays && sinceDays > 0) {
    const d = new Date();
    d.setDate(d.getDate() - sinceDays);
    sinceDate = d.toISOString();
  }

  // FREE TIER: read from local storage
  if (!hasSupabase()) {
    try {
      const queryTimer = new Timer();
      const storage = getStorage();

      const filters: Record<string, string> = { is_active: "eq.true" };
      if (project) filters.project = project;
      if (typeFilter) filters.learning_type = typeFilter;
      if (severityFilter) filters.severity = severityFilter;

      const records = await storage.query<LogEntry>("learnings", {
        filters,
        order: "created_at.desc",
      });

      // Also fetch decisions (unless filtering by learning_type or severity, which don't apply to decisions)
      let allEntries: LogEntry[] = [...records];
      if (!typeFilter && !severityFilter) {
        const decisions = (await storage.query<{
          id: string;
          title: string;
          decision: string;
          created_at: string;
          linear_issue?: string;
          project?: string;
        }>("decisions", { order: "created_at.desc" })).filter((d) => (d.project || "default") === project);

        const retirements = await getRetirements(decisions.map(d => d.id));
        const decisionEntries: LogEntry[] = decisions.map(d => ({
          id: d.id,
          title: d.title,
          learning_type: "decision",
          severity: "",
          created_at: d.created_at,
          source_linear_issue: d.linear_issue,
          project: d.project || project,
          ...(retirements.has(d.id) && { retired: describeRetirement(retirements.get(d.id)!) }),
        }));
        allEntries = [...allEntries, ...decisionEntries];
      }

      // Sort by created_at descending
      allEntries.sort((a, b) => b.created_at.localeCompare(a.created_at));

      // Post-filter by since date (local storage doesn't support gte filters)
      let filtered = allEntries;
      if (sinceDate) {
        filtered = filtered.filter(r => r.created_at >= sinceDate!);
      }
      const nextOffset = filtered.length > offset + limit ? offset + limit : undefined;
      filtered = filtered.slice(offset, offset + limit);

      const queryLatencyMs = queryTimer.stop();
      const latencyMs = timer.stop();

      const filtersObj = {
        project,
        learning_type: typeFilter,
        severity: severityFilter,
        since_days: sinceDays,
        since_date: sinceDate ? formatTimestamp(sinceDate) : undefined,
      };

      return {
        entries: filtered.map(e => ({ ...e, created_at: formatTimestamp(e.created_at) })),
        total: filtered.length,
        ...(nextOffset && { next_offset: nextOffset }),
        filters: filtersObj,
        display: buildLogDisplay(filtered, filtered.length, filtersObj, offset, nextOffset),
        performance: buildPerformanceData("log", latencyMs, filtered.length, {
          search_mode: "local",
        }),
      };
    } catch (error) {
      return logFailed(error, project, timer.stop());
    }
  }

  // PRO/DEV TIER: Direct Supabase REST query
  if (!supabase.isConfigured()) {
    const latencyMs = timer.stop();
    return {
      entries: [],
      total: 0,
      filters: { project },
      display: buildLogDisplay([], 0, { project }),
      performance: buildPerformanceData("log", latencyMs, 0),
    };
  }

  try {
    const queryTimer = new Timer();

    // Build PostgREST filters
    const filters: Record<string, string> = {
      project,
      is_active: "eq.true",
    };
    if (typeFilter) {
      filters.learning_type = typeFilter;
    }
    if (severityFilter) {
      filters.severity = severityFilter;
    }
    if (sinceDate) {
      filters.created_at = `gte.${sinceDate}`;
    }

    // One more than asked for, to know whether there is a next page.
    const page = await supabase.directQuery<LogEntry>(getTableName("learnings"), {
      select: "id,title,learning_type,severity,created_at,source_linear_issue,project,persona_name",
      filters,
      order: "created_at.desc,id.asc",
      limit: limit + 1,
      offset,
    });
    const records = page.slice(0, limit);
    const nextOffset = page.length > limit ? offset + limit : undefined;

    const queryLatencyMs = queryTimer.stop();
    const latencyMs = timer.stop();

    const breakdown: PerformanceBreakdown = {
      scar_search: buildComponentPerformance(
        queryLatencyMs,
        "supabase",
        true,
        "not_applicable"
      ),
    };

    const perfData = buildPerformanceData("log", latencyMs, records.length, {
      breakdown,
      search_mode: "remote",
    });

    // Record metrics (fire and forget)
    recordMetrics({
      id: metricsId,
      tool_name: "log",
      tables_searched: [getTableName("learnings")],
      latency_ms: latencyMs,
      result_count: records.length,
      phase_tag: "ad_hoc",
      metadata: { project, limit, typeFilter, severityFilter, sinceDays },
    }).catch(() => {});

    const filtersObj = {
      project,
      learning_type: typeFilter,
      severity: severityFilter,
      since_days: sinceDays,
      since_date: sinceDate ? formatTimestamp(sinceDate) : undefined,
    };

    return {
      entries: records.map(e => ({ ...e, created_at: formatTimestamp(e.created_at) })),
      total: records.length,
      ...(nextOffset && { next_offset: nextOffset }),
      filters: filtersObj,
      display: buildLogDisplay(records, records.length, filtersObj, offset, nextOffset),
      performance: perfData,
    };
  } catch (error) {
    return logFailed(error, project, timer.stop());
  }
}
