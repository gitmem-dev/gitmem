/**
 * Reading decisions, and finding records by their words (GIT-147).
 *
 * Decisions are matched on words, not meaning: no setup.sql has a function for
 * vector search over decisions, and fetching every embedding on each search
 * would cost megabytes.
 */

import * as supabase from "./supabase-client.js";
import { getStorage } from "./storage.js";
import { getTableName, hasSupabase } from "./tier.js";
import { bm25Search, tokenize } from "./bm25.js";
import { getAmendments, getRetirements, rowsById, LifecycleError, type Amendment, type Retirement } from "./record-lifecycle.js";

export interface Decision {
  id: string;
  title: string;
  decision: string;
  rationale: string;
  decision_date: string;
  created_at?: string;
  project?: string | null;
  linear_issue?: string | null;
  alternatives_considered?: string[] | null;
  personas_involved?: string[] | null;
  docs_affected?: string[] | null;
}

export interface RetiredLearning {
  id: string;
  title: string;
  description: string;
  severity: string;
  learning_type: string;
  source_linear_issue?: string | null;
}

/** What has happened to a record since it was written. */
export interface History {
  retirement?: Retirement;
  /** Decisions only. Absent when nothing changed. */
  amendments?: Amendment[];
}

export type Found<T> = T & { similarity: number } & History;

const FULL = "id,title,decision,rationale,decision_date,created_at,project,linear_issue,alternatives_considered,personas_involved,docs_affected";
const LISTED = "id,title,decision,decision_date,created_at,project,linear_issue";
const DECISION_TEXT = ["title", "decision", "rationale", "linear_issue"] as const;
const LEARNING_TEXT = ["title", "description"] as const;
/** Newest matches ranked per search. */
const CANDIDATES = 200;

const STOP_WORDS = new Set(
  ("a about an and are as at be been but by can decide decided decision decisions did do does for from had has have how if in into is it its " +
   "not of on or our should so than that the their then there these they this to was we were what when " +
   "where which who why will with you your").split(" ")
);

/** "payments" -> "payment", so either form finds the other. Only when what is left still occurs in the word itself. */
function wordStart(word: string): string {
  if (!/^[a-z0-9]+$/.test(word)) return word;
  const stem = tokenize(word)[0];
  return stem && word.startsWith(stem) ? stem : word;
}

/** Letters and digits only, so a term is safe inside a PostgREST filter. */
export function searchTerms(query: string): string[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const meaningful = words.filter((w) => !STOP_WORDS.has(w));
  return [...new Set((meaningful.length > 0 ? meaningful : words).map(wordStart))];
}

const anyColumn = (columns: readonly string[], terms: string[]) =>
  terms.flatMap((t) => columns.map((c) => `${c}.ilike.*${t}*`)).join(",");

const textOf = (row: object, columns: readonly string[]) =>
  columns.map((c) => String((row as Record<string, unknown>)[c] ?? "")).join(" ").toLowerCase();

/** Rows holding at least half of the terms, best first. similarity is the share of terms found. */
function rank<T extends { id: string; title: string }>(
  rows: T[],
  query: string,
  terms: string[],
  columns: readonly string[],
  k: number
): Array<T & { similarity: number }> {
  const scored = rows
    .map((r) => {
      const text = textOf(r, columns);
      return { ...r, similarity: terms.filter((t) => text.includes(t)).length / terms.length };
    })
    .filter((r) => r.similarity >= 0.5);
  const order = new Map(
    bm25Search(query, scored.map((r) => ({
      id: r.id,
      fields: [{ text: r.title, boost: 3 }, { text: textOf(r, columns), boost: 1 }],
    })), scored.length).map((r) => [r.id, r.score])
  );
  return scored
    .sort((a, b) => b.similarity - a.similarity || (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0))
    .slice(0, k);
}

async function withRetirements<T extends { id: string }>(rows: T[]): Promise<Array<T & { retirement?: Retirement }>> {
  const retirements = await getRetirements(rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, retirement: retirements.get(r.id) }));
}

async function withHistory<T extends Decision>(rows: T[]): Promise<Array<T & History>> {
  const [retired, amendments] = await Promise.all([withRetirements(rows), getAmendments(rows.map((r) => r.id))]);
  return retired.map((r) => (amendments.has(r.id) ? { ...r, amendments: amendments.get(r.id) } : r));
}

/** Decisions of every project, like the rest of search. Retired ones carry what retired them. */
export async function searchDecisions(query: string, k: number): Promise<Array<Found<Decision>>> {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const rows = hasSupabase()
    ? await supabase.directQuery<Decision>(getTableName("decisions_lite"), {
        select: "id,title,decision,rationale,decision_date,project,linear_issue",
        filters: { or: `(${anyColumn(DECISION_TEXT, terms)})` },
        order: "decision_date.desc,created_at.desc",
        limit: CANDIDATES,
      })
    : await getStorage().query<Decision>("decisions", {});
  return withHistory(rank(rows, query, terms, DECISION_TEXT, k));
}

/**
 * Learnings retired with a link. One retired by archive_learning has none and
 * stays out of search, as that tool promises.
 */
export async function searchRetiredLearnings(
  query: string,
  k: number,
  filters: { severity?: string; learning_type?: string } = {}
): Promise<Array<Found<RetiredLearning>>> {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  let rows: RetiredLearning[];
  if (hasSupabase()) {
    rows = await supabase.directQuery<RetiredLearning>(getTableName("learnings"), {
      select: "id,title,description,severity,learning_type,source_linear_issue",
      filters: {
        is_active: "eq.false",
        or: `(${anyColumn(LEARNING_TEXT, terms)})`,
        ...(filters.severity && { severity: `eq.${filters.severity}` }),
        ...(filters.learning_type && { learning_type: `eq.${filters.learning_type}` }),
      },
      order: "updated_at.desc",
      limit: CANDIDATES,
    });
  } else {
    rows = (await getStorage().query<RetiredLearning & { is_active?: boolean }>("learnings", {})).filter(
      (r) =>
        r.is_active === false &&
        (!filters.severity || r.severity === filters.severity) &&
        (!filters.learning_type || r.learning_type === filters.learning_type)
    );
  }
  const linked = (await withRetirements(rank(rows, query, terms, LEARNING_TEXT, rows.length))).filter((r) => r.retirement);
  return linked.slice(0, k);
}

export interface DecisionFilter {
  project: string;
  query?: string;
  /** YYYY-MM-DD, inclusive. */
  since?: string;
  until?: string;
}

/** Every decision that matches, newest first. A query matches when all its words are found. */
export async function listDecisions(filter: DecisionFilter): Promise<Array<Decision & History>> {
  const terms = filter.query ? searchTerms(filter.query) : [];
  if (!hasSupabase()) {
    const rows = (await getStorage().query<Decision>("decisions", {}))
      .filter((d) =>
        (d.project || "default") === filter.project &&
        (!filter.since || d.decision_date >= filter.since) &&
        (!filter.until || d.decision_date <= filter.until) &&
        terms.every((t) => textOf(d, DECISION_TEXT).includes(t)))
      .sort((a, b) =>
        b.decision_date.localeCompare(a.decision_date) || (b.created_at ?? "").localeCompare(a.created_at ?? ""));
    return withHistory(rows);
  }

  const conditions = [
    ...(filter.since ? [`decision_date.gte.${filter.since}`] : []),
    ...(filter.until ? [`decision_date.lte.${filter.until}`] : []),
    ...terms.map((t) => `or(${anyColumn(DECISION_TEXT, [t])})`),
  ];
  const rows = await supabase.directQueryAll<Decision>(getTableName("decisions_lite"), {
    select: LISTED,
    filters: {
      project: `eq.${filter.project}`,
      ...(conditions.length > 0 && { and: `(${conditions.join(",")})` }),
    },
    order: "decision_date.desc,created_at.desc,id.asc",
  });
  return withHistory(rows);
}

/** One decision in full, by id or id prefix. */
export async function getDecision(id: string): Promise<Decision & History> {
  const rows = await rowsById<Decision>("decisions", id, FULL);
  if (rows.length === 0) throw new LifecycleError(`No decision found with ID "${id}".`);
  if (rows.length > 1) throw new LifecycleError(`ID "${id}" is ambiguous: ${rows.map((r) => r.id).join(", ")}`);
  return (await withHistory(rows))[0];
}
