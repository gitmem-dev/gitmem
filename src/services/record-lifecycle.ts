/**
 * Retiring learnings and decisions (GIT-147).
 *
 * A retired record keeps its row. What retired it is one knowledge_triples row:
 *
 *   subject      the replacement's id, or "Evidence: <text>"
 *   predicate    supersedes
 *   object       the retired record's id
 *   source_type  lifecycle, or lifecycle_reopened once it has been undone
 *
 * That table and predicate exist in every setup.sql since v1.8.0, so nobody
 * has to change their database. A new column or predicate would be refused
 * there. On the free tier the same rows are kept in knowledge_triples.json.
 *
 * Records retired in one call share a "batch-<id>" entry in the row's domain
 * list, so one call can bring them all back.
 *
 * A decision that is only partly changed is not retired. It gets a row with
 * source_type "amendment" and subject "Amended by <id>: <what changed>".
 * Versions that do not know it ignore it.
 *
 * A learning also gets is_active=false. That is what takes it out of recall,
 * in older versions sharing the store too. A decision has no such column: the
 * row above is all there is, and readers of decisions have to look for it.
 */

import { randomUUID as uuidv4 } from "crypto";
import * as supabase from "./supabase-client.js";
import { supportedColumns } from "./store-columns.js";
import { getAgentIdentity } from "./agent-detection.js";
import { getStorage } from "./storage.js";
import { getTableName, hasSupabase } from "./tier.js";

export const LINK_TABLE = "knowledge_triples";
const ACTIVE = "lifecycle";
const REOPENED = "lifecycle_reopened";
const EVIDENCE_PREFIX = "Evidence: ";
const AMENDMENT = "amendment";
const AMENDMENT_RE = /^Amended by ([0-9a-f-]{36}): ([\s\S]*)$/i;
const BATCH_PREFIX = "batch-";

const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_PREFIX_RE = /^[0-9a-f]{4,32}$/i;
/** Ids per request, to keep the URL near 4 KB. */
const ID_CHUNK = 100;

export interface StoredRecord {
  kind: "learning" | "decision";
  id: string;
  title: string;
  project: string;
  /** learnings.is_active. Always true for a decision, which has no such column. */
  active: boolean;
}

export interface Retirement {
  /** Id of the record that replaces it, or null. */
  replaced_by: string | null;
  /** Why it was retired without a replacement, or null. */
  evidence: string | null;
  at: string;
}

interface LinkRow extends Record<string, unknown> {
  id: string;
  subject: string;
  predicate: string;
  object: string;
  event_time: string;
  source_type: string | null;
  domain?: string[] | null;
}

/** A request that cannot be carried out as asked. Nothing was written. */
export class LifecycleError extends Error {}

/**
 * GIT-119: the UUIDs a hex prefix covers, as an inclusive range. uuid values
 * order bytewise, i.e. by their hex digits, so prefix+"000…" .. prefix+"fff…"
 * is exactly the set that starts with the prefix. (Postgres has no LIKE on uuid.)
 */
export function uuidRangeForPrefix(prefix: string): [string, string] {
  const fmt = (hex: string) =>
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return [fmt(prefix.padEnd(32, "0")), fmt(prefix.padEnd(32, "f"))];
}

export const shortId = (id: string) => id.slice(0, 8);

/** "replaced by 1a2b3c4d", or "retired: fixed in #12". */
export function describeRetirement(r: Retirement, maxEvidence = 80): string {
  if (r.replaced_by) return `replaced by ${shortId(r.replaced_by)}`;
  const evidence = r.evidence ?? "";
  return `retired: ${evidence.length > maxEvidence ? `${evidence.slice(0, maxEvidence - 1)}…` : evidence}`;
}

// --- Finding records ---

/** Rows of one table whose id is, or starts with, `id`. At most two: enough to see it is ambiguous. */
export async function rowsById<T extends { id: string }>(
  collection: "learnings" | "decisions",
  id: string,
  select: string
): Promise<T[]> {
  const input = id.trim().toLowerCase();
  const prefix = input.replace(/-/g, "");

  if (!hasSupabase()) {
    const all = await getStorage().query<T>(collection, {});
    const exact = all.filter((r) => r.id.toLowerCase() === input);
    if (exact.length > 0) return exact;
    if (!HEX_PREFIX_RE.test(prefix)) return [];
    return all.filter((r) => r.id.replace(/-/g, "").toLowerCase().startsWith(prefix)).slice(0, 2);
  }

  if (!HEX_PREFIX_RE.test(prefix)) return [];
  const [low, high] = uuidRangeForPrefix(prefix);
  return supabase.directQuery<T>(getTableName(collection), {
    select,
    filters: FULL_UUID_RE.test(input) ? { id: `eq.${input}` } : { and: `(id.gte.${low},id.lte.${high})` },
    limit: 2,
  });
}

/** The learning or decision with this id or id prefix. */
export async function findRecord(id: string): Promise<StoredRecord> {
  type Row = { id: string; title: string; project?: string | null; is_active?: boolean | null };
  const [learnings, decisions] = await Promise.all([
    rowsById<Row>("learnings", id, "id,title,project,is_active"),
    rowsById<Row>("decisions", id, "id,title,project"),
  ]);
  const found = [
    ...learnings.map((r) => ({ kind: "learning" as const, active: r.is_active !== false, r })),
    ...decisions.map((r) => ({ kind: "decision" as const, active: true, r })),
  ];
  if (found.length === 0) {
    throw new LifecycleError(`No learning or decision found with ID "${id}". Use the full UUID or at least its first 4 characters.`);
  }
  if (found.length > 1) {
    throw new LifecycleError(`ID "${id}" is ambiguous: ${found.map(({ r }) => r.id).join(", ")}`);
  }
  const { kind, active, r } = found[0];
  return { kind, id: r.id, title: r.title, project: r.project || "default", active };
}

// --- Reading links ---

function toRetirement(row: LinkRow): Retirement {
  const byEvidence = row.subject.startsWith(EVIDENCE_PREFIX);
  return {
    replaced_by: byEvidence ? null : row.subject,
    evidence: byEvidence ? row.subject.slice(EVIDENCE_PREFIX.length) : null,
    at: row.event_time,
  };
}

async function activeLinks(column: "subject" | "object", ids: string[]): Promise<LinkRow[]> {
  if (ids.length === 0) return [];
  if (!hasSupabase()) {
    const wanted = new Set(ids);
    const all = await getStorage().query<LinkRow>(LINK_TABLE, { order: "event_time.asc" });
    return all.filter((r) => r.source_type === ACTIVE && wanted.has(r[column]));
  }
  const rows: LinkRow[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = supabase.safeInFilter(ids.slice(i, i + ID_CHUNK));
    rows.push(...await supabase.directQueryAll<LinkRow>(LINK_TABLE, {
      select: "id,subject,predicate,object,event_time,source_type",
      filters: {
        ...(column === "object" ? { object: chunk } : { subject: chunk }),
        predicate: "eq.supersedes",
        source_type: `eq.${ACTIVE}`,
      },
      order: "event_time.asc",
    }));
  }
  return rows;
}

/** What retired each of these records. Records without a link are absent. */
export async function getRetirements(ids: string[]): Promise<Map<string, Retirement>> {
  // Oldest first, so if there are ever two the newest wins.
  return new Map((await activeLinks("object", ids)).map((r) => [r.object, toRetirement(r)]));
}

/** Ids of the records this one replaces. */
export async function getReplacedIds(id: string): Promise<string[]> {
  return [...new Set((await activeLinks("subject", [id])).map((r) => r.object))];
}

// --- Writing ---

async function insertLink(
  record: StoredRecord,
  subject: string,
  { predicate = "supersedes", sourceType = ACTIVE, batch }: { predicate?: string; sourceType?: string; batch?: string } = {}
): Promise<void> {
  const now = new Date().toISOString();
  const row = {
    id: uuidv4(),
    subject,
    predicate,
    object: record.id,
    event_time: now,
    decay_weight: 1.0,
    half_life_days: 9999,
    decay_floor: 0.1,
    source_type: sourceType,
    // Left empty: recall prints the triples whose source_id is the scar it shows.
    source_id: null,
    source_linear_issue: null,
    domain: batch ? [BATCH_PREFIX + batch] : [],
    project: record.project,
    created_at: now,
    updated_at: now,
    created_by: getAgentIdentity(),
  };
  // Not through getStorage() on Pro: it adds the table prefix, and this table has none.
  if (hasSupabase()) await supabase.directUpsert(LINK_TABLE, row);
  else await getStorage().upsert(LINK_TABLE, row);
}

/** Mark the record's links as undone. They stay in the store as history. */
async function closeLinks(id: string): Promise<void> {
  const change = { source_type: REOPENED, updated_at: new Date().toISOString() };
  if (hasSupabase()) {
    await supabase.directPatch(
      LINK_TABLE,
      { object: `eq.${id}`, predicate: "eq.supersedes", source_type: `eq.${ACTIVE}` },
      change
    );
    return;
  }
  for (const link of await activeLinks("object", [id])) {
    await getStorage().upsert(LINK_TABLE, { ...link, ...change });
  }
}

async function setLearningActive(id: string, active: boolean): Promise<void> {
  const now = new Date().toISOString();
  const archivedAt = active ? null : now;
  if (!hasSupabase()) {
    await getStorage().upsert("learnings", { id, is_active: active, archived_at: archivedAt, updated_at: now });
    return;
  }
  const table = getTableName("learnings");
  // archived_at is not in setup.sql; an unknown column fails the whole PATCH.
  const hasArchivedAt = (await supportedColumns(table, ["archived_at"])).has("archived_at");
  const patched = await supabase.directPatch(table, { id: `eq.${id}` }, {
    is_active: active,
    ...(hasArchivedAt && { archived_at: archivedAt }),
  });
  if (patched.count === 0) throw new Error(`Learning ${id} was not updated in the store`);
}

/** Throws if the record is already retired by something. An archived learning has no link and may still get one. */
async function assertNotRetired(record: StoredRecord): Promise<void> {
  const link = (await getRetirements([record.id])).get(record.id);
  if (!link) return;
  if (record.kind === "learning" && record.active) {
    // Reactivated some other way. The leftover link means nothing now.
    await closeLinks(record.id);
    return;
  }
  throw new LifecycleError(`"${record.title}" (${shortId(record.id)}) is already ${describeRetirement(link)}. Reopen it first to change that.`);
}

function assertSameProject(old: StoredRecord, project: string): void {
  if (old.project !== project) {
    throw new LifecycleError(
      `"${old.title}" (${shortId(old.id)}) is in project "${old.project}" and its replacement is in "${project}". Both must be in the same project.`
    );
  }
}

async function write(record: StoredRecord, subject: string, batch?: string): Promise<void> {
  await insertLink(record, subject, { batch });
  if (record.kind !== "learning") return;
  try {
    await setLearningActive(record.id, false);
  } catch (error) {
    // Still active, so do not leave a link saying otherwise.
    await closeLinks(record.id).catch(() => {});
    throw error;
  }
}

/** Throws if `next` cannot replace `old`. Writes nothing. */
async function assertReplaceable(old: StoredRecord, next: StoredRecord): Promise<void> {
  if (old.id === next.id) throw new LifecycleError("A record cannot replace itself.");
  assertSameProject(old, next.project);
  await assertNotRetired(old);

  // Follow what replaced the replacement. Reaching `old` would close a circle.
  const seen = new Set<string>([next.id]);
  for (let id: string | null = next.id; id; ) {
    const link: Retirement | undefined = (await getRetirements([id])).get(id);
    id = link?.replaced_by ?? null;
    if (id === old.id) {
      throw new LifecycleError(
        `Circular: "${next.title}" (${shortId(next.id)}) was itself replaced, directly or through others, by "${old.title}" (${shortId(old.id)}).`
      );
    }
    if (id && seen.has(id)) break;
    if (id) seen.add(id);
  }
}

/** Retire `old` because `next` replaces it. */
export async function replaceRecord(old: StoredRecord, next: StoredRecord): Promise<void> {
  await assertReplaceable(old, next);
  await write(old, next.id);
}

function evidenceSubject(evidence: string): string {
  const text = evidence.trim();
  if (!text) throw new LifecycleError("Evidence is required: a commit, a PR, or the reason it no longer applies.");
  return EVIDENCE_PREFIX + text;
}

/** Retire `record` because it is fixed or no longer true. */
export async function resolveRecord(record: StoredRecord, evidence: string): Promise<void> {
  const subject = evidenceSubject(evidence);
  await assertNotRetired(record);
  await write(record, subject);
}

/**
 * Retire several records for one reason. Everything is checked before anything
 * is written, so a wrong id in the list changes nothing. If the store fails part
 * way, the ones already done are brought back.
 */
export async function retireBatch(
  records: StoredRecord[],
  reason: { next: StoredRecord } | { evidence: string }
): Promise<string> {
  const subject = "next" in reason ? reason.next.id : evidenceSubject(reason.evidence);
  for (const record of records) {
    if (record.kind === "learning" && !record.active) {
      throw new LifecycleError(`"${record.title}" (${shortId(record.id)}) is already archived. Leave it out of the list.`);
    }
    if ("next" in reason) await assertReplaceable(record, reason.next);
    else await assertNotRetired(record);
  }
  const batch = uuidv4().slice(0, 8);
  const done: StoredRecord[] = [];
  try {
    for (const record of records) {
      await write(record, subject, batch);
      done.push(record);
    }
  } catch (error) {
    const stuck: string[] = [];
    for (const record of done) {
      await reopenRecord({ ...record, active: record.kind === "decision" }).catch(() => stuck.push(shortId(record.id)));
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(stuck.length === 0 ? message : `${message} These stayed retired: ${stuck.join(", ")}`);
  }
  return batch;
}

/** Some records of a batch were reopened, and then the store failed. */
export class PartlyReopenedError extends Error {
  constructor(message: string, readonly reopened: StoredRecord[]) {
    super(message);
    this.name = "PartlyReopenedError";
  }
}

/**
 * Bring back what one retireBatch call retired and nothing has changed since.
 * `missing`: ids of records that somebody deleted from the store in the meantime.
 */
export async function reopenBatch(batch: string): Promise<{ records: StoredRecord[]; missing: string[] }> {
  const id = batch.trim().toLowerCase().replace(BATCH_PREFIX, "");
  if (!/^[0-9a-f]{8}$/.test(id)) throw new LifecycleError(`"${batch}" is not a batch ID. It has 8 characters, as retire_record printed it.`);
  const tag = BATCH_PREFIX + id;
  const links = hasSupabase()
    ? await supabase.directQueryAll<LinkRow>(LINK_TABLE, {
        select: "id,object",
        filters: { predicate: "eq.supersedes", source_type: `eq.${ACTIVE}`, domain: `cs.{${tag}}` },
        order: "event_time.asc,id.asc",
      })
    : (await getStorage().query<LinkRow>(LINK_TABLE, {})).filter((r) => r.source_type === ACTIVE && r.domain?.includes(tag));
  if (links.length === 0) throw new LifecycleError(`Nothing is retired under batch ${id}.`);
  const records: StoredRecord[] = [];
  const missing: string[] = [];
  try {
    for (const { object } of links) {
      const found = await Promise.all([rowsById("learnings", object, "id"), rowsById("decisions", object, "id")]);
      if (found.flat().length === 0) {
        missing.push(object);
        continue;
      }
      const record = await findRecord(object);
      await reopenRecord(record);
      records.push(record);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PartlyReopenedError(`${records.length} of ${links.length} were reopened. Run it again for the rest. ${message}`, records);
  }
  if (records.length === 0) throw new LifecycleError(`The records retired under batch ${id} are no longer in the store.`);
  return { records, missing };
}

// --- Amending decisions ---

export interface Amendment {
  /** Id of the decision that changed part of this one. */
  by: string;
  what_changed: string;
  at: string;
}

/** Check a new decision's `amends` list before the decision is written. */
export async function findAmendable(
  amends: Array<{ id: string; what_changed: string }>,
  project: string
): Promise<Array<{ record: StoredRecord; what_changed: string }>> {
  const found = [];
  for (const { id, what_changed } of amends) {
    const record = await findRecord(id);
    if (record.kind !== "decision") {
      throw new LifecycleError(`"${record.title}" (${shortId(record.id)}) is a learning. Only decisions can be amended; to change a learning, replace it with supersedes.`);
    }
    if (record.project !== project) {
      throw new LifecycleError(`"${record.title}" (${shortId(record.id)}) is in project "${record.project}", not "${project}". Both must be in the same project.`);
    }
    await assertNotRetired(record);
    found.push({ record, what_changed: what_changed.trim() });
  }
  return found;
}

/** Note on each decision what the one just created changes in it. Returns lines for the tool's answer. */
export async function writeAmendments(
  amends: Array<{ record: StoredRecord; what_changed: string }>,
  newId: string
): Promise<string[]> {
  const lines: string[] = [];
  for (const { record, what_changed } of amends) {
    try {
      await insertLink(record, `Amended by ${newId}: ${what_changed}`, { predicate: "influenced_by", sourceType: AMENDMENT });
      lines.push(`Amends ${shortId(record.id)} "${record.title}": ${what_changed}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lines.push(`NOT noted on ${shortId(record.id)} "${record.title}" (${message}). The new decision itself is saved.`);
    }
  }
  return lines;
}

/** What later decisions changed in these, oldest first. An amendment ends when the decision that made it is retired. */
export async function getAmendments(ids: string[]): Promise<Map<string, Amendment[]>> {
  const byDecision = new Map<string, Amendment[]>();
  if (ids.length === 0) return byDecision;
  let rows: LinkRow[] = [];
  if (hasSupabase()) {
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      rows.push(...await supabase.directQueryAll<LinkRow>(LINK_TABLE, {
        select: "id,subject,object,event_time",
        filters: { object: supabase.safeInFilter(ids.slice(i, i + ID_CHUNK)), source_type: `eq.${AMENDMENT}` },
        order: "event_time.asc,id.asc",
      }));
    }
  } else {
    const wanted = new Set(ids);
    rows = (await getStorage().query<LinkRow>(LINK_TABLE, { order: "event_time.asc" }))
      .filter((r) => r.source_type === AMENDMENT && wanted.has(r.object));
  }
  const parsed = rows.flatMap((r) => {
    const [, by, what_changed] = r.subject.match(AMENDMENT_RE) ?? [];
    return by ? [{ object: r.object, amendment: { by, what_changed, at: r.event_time } }] : [];
  });
  const retired = await getRetirements([...new Set(parsed.map((p) => p.amendment.by))]);
  for (const { object, amendment } of parsed) {
    if (!retired.has(amendment.by)) byDecision.set(object, [...(byDecision.get(object) ?? []), amendment]);
  }
  return byDecision;
}

/** Undo a retirement, or an archive_learning. */
export async function reopenRecord(record: StoredRecord): Promise<void> {
  const link = (await getRetirements([record.id])).get(record.id);
  if (!link && record.active) {
    throw new LifecycleError(`"${record.title}" (${shortId(record.id)}) is not retired.`);
  }
  if (record.kind === "learning" && !record.active) await setLearningActive(record.id, true);
  if (link) await closeLinks(record.id);
}

// --- Replacing while creating ---

/**
 * Check a new record's `supersedes` list before the record is written, so a
 * wrong id costs a retry rather than a half-done change.
 */
export async function findReplaceable(ids: string[], project: string): Promise<StoredRecord[]> {
  const records = new Map<string, StoredRecord>();
  for (const id of ids) {
    const record = await findRecord(id);
    assertSameProject(record, project);
    await assertNotRetired(record);
    records.set(record.id, record);
  }
  return [...records.values()];
}

/** Retire each record in favour of the one just created. Returns lines for the tool's answer. */
export async function retireReplaced(records: StoredRecord[], newId: string): Promise<{ lines: string[]; failed: string[] }> {
  const lines: string[] = [];
  const failed: string[] = [];
  for (const record of records) {
    try {
      await write(record, newId);
      lines.push(`Replaces ${shortId(record.id)} "${record.title}"`);
    } catch (error) {
      failed.push(record.id);
      const message = error instanceof Error ? error.message : String(error);
      lines.push(
        `NOT retired: ${shortId(record.id)} "${record.title}" (${message}). ` +
        `Try again: retire_record(id: "${record.id}", replaced_by: "${newId}")`
      );
    }
  }
  return { lines, failed };
}
