/**
 * Finding records that could be retired (GIT-147).
 *
 * Read-only, and no model call. Two sources: records that say nearly the same
 * thing, and the reasons agents gave when a recalled scar did not apply.
 * Everything here is a suggestion for a person to read. Records that look alike
 * may also contradict each other, so nothing is ever retired from this alone.
 */

import { COMMON_WORDS, tokenize } from "./bm25.js";

/**
 * Measured on a real store of 657 learnings (2026-12-30). Pairs this close in
 * meaning were nearly all the same lesson written twice; a little lower, most
 * were different lessons on one subject.
 */
export const ALIKE_BY_MEANING = 0.78;
/** Enough on words alone, for a pair without embeddings. */
export const ALIKE_BY_WORDS = 0.5;
/**
 * A pair alike in meaning must also share this much wording. It costs few real
 * pairs (49 of 58 kept), and embedding models differ in how high they score
 * texts that have little to do with each other.
 */
export const SHARED_WORDS = 0.3;
/** Two very short records can agree fully on one word. That is not enough to call them the same. */
const MIN_SHARED = 3;

/** Comparing is quadratic. The newest are the ones worth checking. */
export const MAX_COMPARED = 1500;

/** With few records, a word both use looks common and counts for little. Pretend there are at least this many. */
const MIN_CORPUS = 50;

export interface Comparable {
  id: string;
  title: string;
  text: string;
  /** Only records of the same group are compared. */
  group: string;
}

export interface AlikeGroup {
  ids: string[];
  /** Lowest similarity to the record the group formed around. */
  similarity: number;
  by: "meaning" | "words";
}

/** Word weights per record, unit length, so a dot product is a cosine. */
function wordWeights(items: Comparable[]): Array<Map<string, number>> {
  const counts = items.map((item) => {
    const count = new Map<string, number>();
    // The title twice: two titles that agree say more than two long texts that do.
    for (const word of tokenize(`${item.title} ${item.title} ${item.text}`)) {
      if (!COMMON_WORDS.has(word)) count.set(word, (count.get(word) ?? 0) + 1);
    }
    return count;
  });
  const holders = new Map<string, number>();
  for (const count of counts) for (const word of count.keys()) holders.set(word, (holders.get(word) ?? 0) + 1);
  const corpus = Math.max(items.length, MIN_CORPUS) + 1;
  return counts.map((count) => {
    const weights = new Map([...count].map(([word, n]) => [word, (1 + Math.log(n)) * Math.log(corpus / holders.get(word)!)]));
    const length = Math.sqrt([...weights.values()].reduce((sum, w) => sum + w * w, 0)) || 1;
    for (const [word, w] of weights) weights.set(word, w / length);
    return weights;
  });
}

const dot = (a: number[], b: number[]) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};

/**
 * Groups of records that say nearly the same thing, largest first. Every member
 * is alike to one record in the middle, not merely to some other member:
 * chaining would end with a group whose ends have nothing in common.
 *
 * vectors: unit-length embeddings by id. A pair without them is compared on words.
 */
export async function groupAlike(items: Comparable[], vectors: Map<string, number[]> = new Map()): Promise<AlikeGroup[]> {
  const weights = wordWeights(items);
  const near = items.map(() => new Map<number, { similarity: number; by: AlikeGroup["by"] }>());
  for (let i = 0; i < items.length; i++) {
    // Seconds of work on a large store. Let the server answer other calls in between.
    if (i % 25 === 24) await new Promise((resolve) => setImmediate(resolve));
    const vi = vectors.get(items[i].id);
    for (let j = i + 1; j < items.length; j++) {
      if (items[i].group !== items[j].group) continue;
      const [small, large] = weights[i].size < weights[j].size ? [weights[i], weights[j]] : [weights[j], weights[i]];
      let words = 0;
      let shared = 0;
      for (const [word, w] of small) {
        const other = large.get(word);
        if (other === undefined) continue;
        words += w * other;
        shared++;
      }
      if (words < SHARED_WORDS || shared < MIN_SHARED) continue;
      const vj = vectors.get(items[j].id);
      let match: { similarity: number; by: AlikeGroup["by"] } | undefined;
      if (vi && vj && vi.length === vj.length) {
        const similarity = dot(vi, vj);
        if (similarity >= ALIKE_BY_MEANING) match = { similarity, by: "meaning" };
      } else if (words >= ALIKE_BY_WORDS) {
        match = { similarity: words, by: "words" };
      }
      if (match) {
        near[i].set(j, match);
        near[j].set(i, match);
      }
    }
  }

  const free = new Set(items.keys());
  const groups: AlikeGroup[] = [];
  for (;;) {
    let middle = -1;
    let best = 0;
    for (const i of free) {
      const size = [...near[i].keys()].filter((j) => free.has(j)).length;
      if (size > best) [middle, best] = [i, size];
    }
    if (middle < 0) break;
    const members = [...near[middle]].filter(([j]) => free.has(j));
    groups.push({
      ids: [middle, ...members.map(([j]) => j)].map((i) => items[i].id),
      similarity: Math.min(...members.map(([, m]) => m.similarity)),
      by: members.every(([, m]) => m.by === "meaning") ? "meaning" : "words",
    });
    for (const i of [middle, ...members.map(([j]) => j)]) free.delete(i);
  }
  return groups;
}

// --- What agents said ---

export interface UsageRow {
  scar_id: string;
  reference_type: string | null;
  reference_context: string | null;
  surfaced_at: string | null;
}

export type ReasonKind = "corrected" | "fixed" | "elsewhere";

export interface Reason {
  kind: ReasonKind;
  /** For "corrected": id of the record the agent named instead. */
  other?: string;
  quote: string;
  at: string;
}

/** session_close writes "<title> (N_A): <what the agent said>". Older versions left out what was said. */
const SAID_RE = / \((?:N_A|REFUTED)\): ([\s\S]+)$/;
const DISMISSED_RE = / \((?:N_A|REFUTED)\)(?::|$)/;

/** "explicit" is what the agent first said. It may have refuted the scar at the end of the same session. */
export const wasDismissed = (row: UsageRow) => DISMISSED_RE.test(row.reference_context ?? "");
export const wasApplied = (row: UsageRow) => row.reference_type === "explicit" && !wasDismissed(row);
const FIXED_RE =
  /\b(?:(?:already|since|now|was|is|been|got) (?:fixed|resolved|removed|deleted|retired|replaced|obsolete|outdated|superseded|deprecated)|no longer (?:exists?|applies|true|used|the case|needed|happens?|possible)|(?:fixed|resolved|removed) (?:in|by|since|with)|out of date|obsolete)\b/i;
const ELSEWHERE_RE =
  /\b(?:(?:different|another|other|wrong|unrelated) (?:project|repo|repository|codebase|product)|not (?:this|our) (?:project|repo|repository|codebase|product))\b/i;
const ID_RE = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\b/gi;

/**
 * Why each record may be out of date, in the agents' own words, newest first.
 * A record that was applied after the remark is left out: it still holds.
 */
export function reasonsFor(rows: UsageRow[], knownIds: string[]): Map<string, Reason[]> {
  const applied = new Map<string, string>();
  for (const row of rows) {
    if (!wasApplied(row) || !row.surfaced_at) continue;
    if (row.surfaced_at > (applied.get(row.scar_id) ?? "")) applied.set(row.scar_id, row.surfaced_at);
  }
  const reasons = new Map<string, Reason[]>();
  for (const row of rows) {
    const quote = row.reference_context?.match(SAID_RE)?.[1].trim();
    const at = row.surfaced_at ?? "";
    if (!quote || at <= (applied.get(row.scar_id) ?? "")) continue;
    const named = (quote.match(ID_RE) ?? []).map((id) => id.toLowerCase());
    // A commit hash can have 8 characters too, so only an id that is a record counts.
    const other = knownIds.filter((id) => id !== row.scar_id && named.some((n) => id.startsWith(n)));
    const found: Omit<Reason, "quote" | "at"> | undefined =
      other.length === 1 ? { kind: "corrected", other: other[0] }
      : ELSEWHERE_RE.test(quote) ? { kind: "elsewhere" }
      : FIXED_RE.test(quote) ? { kind: "fixed" }
      : undefined;
    if (found) reasons.set(row.scar_id, [...(reasons.get(row.scar_id) ?? []), { ...found, quote, at }]);
  }
  for (const list of reasons.values()) list.sort((a, b) => b.at.localeCompare(a.at));
  return reasons;
}
