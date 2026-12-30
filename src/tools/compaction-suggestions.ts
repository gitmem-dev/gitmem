/**
 * compaction_suggestions Tool (GIT-147)
 *
 * Shows which learnings and decisions could be retired, and why. It changes
 * nothing: each suggestion ends with the call that would act on it, for after
 * somebody has read the records.
 */

import * as supabase from "../services/supabase-client.js";
import { resolveProject } from "../services/project.js";
import { getStorage } from "../services/storage.js";
import { getTableName, hasSupabase } from "../services/tier.js";
import { isStarterLearning } from "../services/gitmem-dir.js";
import { getLocalVectorSearch } from "../services/local-vector-search.js";
import { listDecisions } from "../services/decision-store.js";
import { shortId } from "../services/record-lifecycle.js";
import { Timer } from "../services/metrics.js";
import { dimText, productLine, truncate, wrapDisplay } from "../services/display-protocol.js";
import { groupAlike, reasonsFor, wasApplied, wasDismissed, MAX_COMPARED, type Reason, type UsageRow } from "../services/compaction.js";
import { MAX_IDS } from "../schemas/retire-record.js";
import type { CompactionSuggestionsParams } from "../schemas/compaction-suggestions.js";

interface Entry {
  id: string;
  kind: "learning" | "decision";
  type: string;
  title: string;
  text: string;
  created: string;
  severity: string;
  /** How often agents applied it, and how often they said it did not apply. */
  applied: number;
  dismissed: number;
}

export interface Suggestion {
  reason: "corrected" | "fixed" | "alike" | "elsewhere";
  ids: string[];
  /** Record suggested to stay. Never set for decisions: which one holds is a ruling, not a count. */
  keep?: string;
  why: string;
  quotes: string[];
  /** The call that would act on it. */
  apply: string;
}

export interface CompactionSuggestionsResult {
  success: boolean;
  suggestions: Suggestion[];
  /** Suggestions found, before the limit. */
  total: number;
  error?: string;
  display: string;
  performance_ms: number;
}

const DEFAULT_LIMIT = 10;
const ID_CHUNK = 100;
const SEVERITY_ORDER = ["critical", "high", "medium", "low"];

interface LearningRow {
  id: string;
  title: string;
  description: string | null;
  severity: string | null;
  learning_type: string | null;
  created_at: string | null;
  project?: string | null;
  is_active?: boolean | null;
}

async function loadLearnings(project: string): Promise<Entry[]> {
  const rows = hasSupabase()
    ? await supabase.directQueryAll<LearningRow>(getTableName("learnings"), {
        select: "id,title,description,severity,learning_type,created_at",
        filters: { project: `eq.${project}`, is_active: "not.is.false" },
        order: "created_at.desc,id.asc",
      })
    : (await getStorage().query<LearningRow>("learnings", { order: "created_at.desc" }))
        .filter((r) => r.is_active !== false && (r.project || "default") === project);
  return rows.filter((r) => !isStarterLearning(r)).map((r) => ({
    id: r.id,
    kind: "learning",
    type: r.learning_type || "scar",
    title: r.title,
    text: r.description ?? "",
    created: r.created_at ?? "",
    severity: r.severity ?? "medium",
    applied: 0,
    dismissed: 0,
  }));
}

async function loadDecisions(project: string): Promise<Entry[]> {
  return (await listDecisions({ project })).filter((d) => !d.retirement).map((d) => ({
    id: d.id,
    kind: "decision",
    type: "decision",
    title: d.title,
    text: d.decision,
    created: d.decision_date,
    severity: "",
    applied: 0,
    dismissed: 0,
  }));
}

/** Only Pro keeps what agents said about each scar. */
async function loadUsage(ids: string[]): Promise<UsageRow[]> {
  if (!hasSupabase()) return [];
  const rows: UsageRow[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    rows.push(...await supabase.directQueryAll<UsageRow>(getTableName("scar_usage"), {
      select: "scar_id,reference_type,reference_context,surfaced_at",
      filters: { scar_id: supabase.safeInFilter(ids.slice(i, i + ID_CHUNK)) },
      order: "surfaced_at.asc,id.asc",
    }));
  }
  return rows;
}

const call = (ids: string[], rest: string) =>
  `retire_record(${ids.length === 1 ? `id: "${shortId(ids[0])}"` : `ids: [${ids.map((id) => `"${shortId(id)}"`).join(", ")}]`}, ${rest})`;

/** For a shell, and shells differ in how they quote, so anything but plain text is left for the person to fill in. */
const shellArg = (text: string, otherwise: string) => (/^\w[\w .-]*$/.test(text) ? `"${text}"` : otherwise);

function fromReasons(entries: Map<string, Entry>, reasons: Map<string, Reason[]>, project: string): Suggestion[] {
  const suggestions: Suggestion[] = [];
  for (const [id, list] of reasons) {
    if (!entries.has(id)) continue;
    const kind = (["corrected", "fixed", "elsewhere"] as const).find((k) => list.some((r) => r.kind === k))!;
    const matching = list.filter((r) => r.kind === kind);
    const quotes = matching.slice(0, 3).map((r) => r.quote);
    const times = `${matching.length === 1 ? "An agent" : `Agents, ${matching.length} times,`} said`;
    if (kind === "corrected") {
      const other = matching[0].other!;
      suggestions.push({
        reason: kind, ids: [id, other], keep: other, quotes,
        why: `${times} another record holds instead`,
        apply: call([id], `replaced_by: "${shortId(other)}"`),
      });
    } else if (kind === "fixed") {
      suggestions.push({
        reason: kind, ids: [id], quotes,
        why: `${times} it is fixed or no longer true`,
        apply: call([id], 'evidence: "<the commit, PR or reason>"'),
      });
    } else {
      suggestions.push({
        reason: kind, ids: [id], quotes,
        why: `${times} it belongs to another project`,
        apply: `npx gitmem-mcp migrate-project --from ${shellArg(project, "<this project>")} --to <that project> --match ${shellArg(id, "<words from its title>")} --dry-run`,
      });
    }
  }
  return suggestions;
}

/** The one agents applied most, then the more severe, then the newer. Never the date alone when there is anything better. */
function suggestKeep(members: Entry[]): { keep: Entry; because: string } {
  const sorted = [...members].sort((a, b) =>
    b.applied - a.applied ||
    SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
    b.created.localeCompare(a.created));
  const [keep, next] = sorted;
  const because =
    keep.applied > next.applied ? `applied ${keep.applied}x`
    : keep.severity !== next.severity ? `${keep.severity} severity`
    : "only because it is the newest";
  return { keep, because };
}

async function fromAlike(entries: Map<string, Entry>, vectors: Map<string, number[]>): Promise<Suggestion[]> {
  const items = [...entries.values()].slice(0, MAX_COMPARED).map((e) => ({ id: e.id, title: e.title, text: e.text, group: e.type }));
  return (await groupAlike(items, vectors)).map((group) => {
    const members = group.ids.map((id) => entries.get(id)!);
    const alike = `${members.length} ${members[0].type === "decision" ? "decisions" : `${members[0].type} records`} say nearly the same (by ${group.by})`;
    if (members[0].kind === "decision") {
      const newestFirst = [...members].sort((a, b) => b.created.localeCompare(a.created)).map((m) => m.id);
      return {
        reason: "alike", ids: newestFirst, quotes: [],
        why: `${alike}. Which one holds is for you to say: a later one can be narrower than the one it touches`,
        apply: 'retire_record(ids: [<the ones that no longer hold>], replaced_by: "<the one that does>")',
      };
    }
    const { keep, because } = suggestKeep(members);
    const rest = members.filter((m) => m.id !== keep.id).map((m) => m.id);
    return {
      reason: "alike", ids: [keep.id, ...rest], keep: keep.id, quotes: [],
      why: `${alike}. Suggested to keep: ${shortId(keep.id)}, ${because}` +
        (rest.length > MAX_IDS ? `. The call has the first ${MAX_IDS}; ask again for the rest` : ""),
      apply: call(rest.slice(0, MAX_IDS), `replaced_by: "${shortId(keep.id)}"`),
    };
  });
}

function format(shown: Suggestion[], total: number, entries: Map<string, Entry>, project: string, notes: string[]): string {
  const lines = [productLine("compaction", `${total} suggestion${total === 1 ? "" : "s"} · ${project}`), ""];
  if (total === 0) lines.push("Nothing to suggest.");
  else lines.push("Nothing has been changed. Read the records first, search(\"<id>\") or list_decisions(id): records that look alike can also disagree.", "");
  shown.forEach((s, n) => {
    lines.push(`${n + 1}. ${s.why}`);
    for (const id of s.ids) {
      const e = entries.get(id);
      if (!e) continue;
      const use = e.applied + e.dismissed > 0 ? `, applied ${e.applied}x, did not apply ${e.dismissed}x` : "";
      lines.push(`   ${s.keep === id ? "keep  " : "      "}${shortId(id)}  ${truncate(e.title, 90)}  (${e.created.slice(0, 10)}${use})`);
    }
    for (const quote of s.quotes) lines.push(`   "${truncate(quote.replace(/\s+/g, " "), 160)}"`);
    lines.push(`   ${s.apply}`, "");
  });
  if (total > shown.length) notes.unshift(`${total - shown.length} more (limit)`);
  if (total > 0) notes.push("Ask the person before retiring. Every retire_record can be undone");
  if (notes.length > 0) lines.push(dimText(notes.join(" · ")));
  return lines.join("\n").trimEnd();
}

export async function compactionSuggestions(params: CompactionSuggestionsParams): Promise<CompactionSuggestionsResult> {
  const timer = new Timer();
  try {
    const project = resolveProject(params.project);
    const [learnings, decisions] = await Promise.all([
      params.kind === "decisions" ? [] : loadLearnings(project),
      params.kind === "learnings" ? [] : loadDecisions(project),
    ]);
    const usage = await loadUsage(learnings.map((l) => l.id));
    const learningMap = new Map(learnings.map((l) => [l.id, l]));
    for (const row of usage) {
      const entry = learningMap.get(row.scar_id);
      if (!entry) continue;
      if (wasApplied(row)) entry.applied++;
      else if (wasDismissed(row)) entry.dismissed++;
    }
    const decisionMap = new Map(decisions.map((d) => [d.id, d]));
    const entries = new Map([...learningMap, ...decisionMap]);
    const byReason = fromReasons(learningMap, reasonsFor(usage, [...entries.keys()]), project);
    const vectors: Map<string, number[]> = hasSupabase() ? getLocalVectorSearch().getVectors() : new Map();
    const suggestions = [
      ...byReason.filter((s) => s.reason === "corrected"),
      ...byReason.filter((s) => s.reason === "fixed"),
      ...await fromAlike(learningMap, vectors),
      ...await fromAlike(decisionMap, new Map()),
      ...byReason.filter((s) => s.reason === "elsewhere"),
    ];
    const shown = suggestions.slice(0, params.limit ?? DEFAULT_LIMIT);
    const notes = [learnings, decisions].some((l) => l.length > MAX_COMPARED)
      ? [`Only the newest ${MAX_COMPARED} of each kind were compared`]
      : [];
    // Without its vector a record is only found when the wording is close too.
    const byWords = learnings.slice(0, MAX_COMPARED).filter((l) => !vectors.has(l.id)).length;
    if (hasSupabase() && byWords > 0) {
      notes.push(`${byWords} of ${Math.min(learnings.length, MAX_COMPARED)} learnings were compared by wording only, because the search index of this server does not hold them`);
    }
    return {
      success: true,
      suggestions: shown,
      total: suggestions.length,
      display: wrapDisplay(format(shown, suggestions.length, entries, project, notes)),
      performance_ms: timer.stop(),
    };
  } catch (error) {
    // Said as a failure: "nothing to suggest" would be read as an answer.
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      suggestions: [],
      total: 0,
      error: message,
      display: wrapDisplay(`Could not look for suggestions: ${message}`),
      performance_ms: timer.stop(),
    };
  }
}
