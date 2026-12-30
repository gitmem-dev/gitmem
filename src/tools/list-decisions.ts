/**
 * list_decisions Tool (GIT-147)
 *
 * Read decisions by project, date or text, or open one by ID. session_start
 * shows only the last few days and log shows none on Pro, so before this an
 * older decision could not be read back at all.
 */

import { getProject } from "../services/session-state.js";
import { Timer } from "../services/metrics.js";
import { dimText, productLine, truncate, wrapDisplay } from "../services/display-protocol.js";
import { describeRetirement, getReplacedIds, shortId } from "../services/record-lifecycle.js";
import { getDecision, listDecisions as query, type Decision, type History } from "../services/decision-store.js";
import type { ListDecisionsParams } from "../schemas/list-decisions.js";

export interface ListDecisionsResult {
  success: boolean;
  decisions: Array<Decision & History>;
  /** Matches before paging. */
  total: number;
  /** Matches left out because they are retired. */
  retired_hidden: number;
  error?: string;
  display: string;
  performance_ms: number;
}

const DEFAULT_LIMIT = 20;

function formatOne(d: Decision & History, replaces: string[]): string {
  const lines = [productLine("decision", d.decision_date), "", d.title, `ID: ${d.id}`];
  if (d.retirement) lines.push(`Status: ${describeRetirement(d.retirement, Infinity)} (${d.retirement.at.slice(0, 10)})`);
  if (replaces.length > 0) lines.push(`Replaces: ${replaces.map(shortId).join(", ")}`);
  lines.push(`Project: ${d.project || "default"}`);
  if (d.linear_issue) lines.push(`Issue: ${d.linear_issue}`);
  if (d.amendments) {
    lines.push("", "Changed since, in part:", ...d.amendments.map((a) => `- ${a.at.slice(0, 10)}: ${a.what_changed} (${shortId(a.by)})`));
  }
  lines.push("", "Decision:", d.decision, "", "Rationale:", d.rationale);
  for (const [name, values] of [
    ["Alternatives considered", d.alternatives_considered],
    ["Docs affected", d.docs_affected],
    ["Personas involved", d.personas_involved],
  ] as const) {
    if (values?.length) lines.push("", `${name}:`, ...values.map((v) => `- ${v}`));
  }
  return lines.join("\n");
}

function formatList(
  shown: Array<Decision & History>,
  total: number,
  retiredHidden: number,
  offset: number,
  project: string
): string {
  const range = shown.length > 0 ? `${offset + 1}-${offset + shown.length} of ${total}` : `${total}`;
  const lines = [productLine("decisions", `${range} · ${project}`), ""];
  if (shown.length === 0) lines.push(total > 0 ? "No more decisions." : "No decisions found.");
  for (const d of shown) {
    const issue = d.linear_issue ? `  ${d.linear_issue}` : "";
    lines.push(`${d.decision_date}  ${truncate(d.title, 90)}  id:${shortId(d.id)}${issue}`);
    lines.push(`   ${truncate(d.decision.replace(/\s+/g, " "), 120)}`);
    if (d.retirement) lines.push(`   [${describeRetirement(d.retirement)}]`);
    for (const a of d.amendments ?? []) lines.push(`   Changed by ${shortId(a.by)}: ${truncate(a.what_changed, 100)}`);
  }
  const notes: string[] = [];
  if (offset + shown.length < total && shown.length > 0) notes.push(`More: offset ${offset + shown.length}`);
  if (retiredHidden > 0) notes.push(`${retiredHidden} retired not shown (include_retired: true)`);
  if (shown.length > 0) notes.push('Full text: list_decisions(id: "<id>")');
  if (notes.length > 0) lines.push("", dimText(notes.join(" · ")));
  return lines.join("\n");
}

export async function listDecisions(params: ListDecisionsParams): Promise<ListDecisionsResult> {
  const timer = new Timer();
  try {
    if (params.id) {
      const decision = await getDecision(params.id);
      return {
        success: true,
        decisions: [decision],
        total: 1,
        retired_hidden: 0,
        display: wrapDisplay(formatOne(decision, await getReplacedIds(decision.id))),
        performance_ms: timer.stop(),
      };
    }

    const project = params.project || getProject() || "default";
    const all = await query({ project, query: params.query, since: params.since, until: params.until });
    const visible = params.include_retired ? all : all.filter((d) => !d.retirement);
    const offset = params.offset ?? 0;
    const shown = visible.slice(offset, offset + (params.limit ?? DEFAULT_LIMIT));
    const retiredHidden = all.length - visible.length;
    return {
      success: true,
      decisions: shown,
      total: visible.length,
      retired_hidden: retiredHidden,
      display: wrapDisplay(formatList(shown, visible.length, retiredHidden, offset, project)),
      performance_ms: timer.stop(),
    };
  } catch (error) {
    // Said as a failure: "none found" would be read as an answer.
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      decisions: [],
      total: 0,
      retired_hidden: 0,
      error: message,
      display: wrapDisplay(`Could not read decisions: ${message}`),
      performance_ms: timer.stop(),
    };
  }
}
