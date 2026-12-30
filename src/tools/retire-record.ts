/**
 * retire_record and reopen_record (GIT-147)
 *
 * Take a learning or decision out of recall and session start because another
 * record replaces it, or because it is fixed or no longer true. Nothing is
 * deleted: search still finds it, marked, and reopen_record undoes it.
 */

import { getCache } from "../services/cache.js";
import { refreshIndexAfterWrite } from "../services/startup.js";
import { hasSupabase } from "../services/tier.js";
import { Timer } from "../services/metrics.js";
import { wrapDisplay } from "../services/display-protocol.js";
import { writeResult, notStored } from "../services/write-result.js";
import {
  findRecord,
  replaceRecord,
  resolveRecord,
  reopenRecord as reopen,
  reopenBatch,
  retireBatch,
  shortId,
  LifecycleError,
  PartlyReopenedError,
  type StoredRecord,
} from "../services/record-lifecycle.js";
import type { WriteResult } from "../types/index.js";
import type { RetireRecordParams, ReopenRecordParams } from "../schemas/retire-record.js";

export interface RecordChangeResult extends WriteResult {
  id: string;
  kind?: StoredRecord["kind"];
  /** Set when several records were changed at once. */
  ids?: string[];
  /** Pass to reopen_record to undo the whole call. */
  batch?: string;
  error?: string;
  display: string;
  performance_ms: number;
}

/** Make this server forget what it cached about these records. Returns a line for the user if it could not. */
export async function refreshCaches(records: StoredRecord[]): Promise<string> {
  if (!hasSupabase() || records.length === 0) return "";
  await getCache().clear();
  if (!records.some((r) => r.kind === "learning")) return "";
  const refreshed = await refreshIndexAfterWrite().catch((e: unknown) => ({
    success: false,
    error: e instanceof Error ? e.message : String(e),
  }));
  return refreshed.success
    ? ""
    : `\nThe change is saved, but the recall index was NOT refreshed (${refreshed.error}). It is retried in the background.`;
}

interface Outcome {
  records: StoredRecord[];
  text: string;
  batch?: string;
}

/** `asked` is what the caller named, for when it cannot be resolved. */
async function change(asked: string, verb: string, apply: () => Promise<Outcome>): Promise<RecordChangeResult> {
  const timer = new Timer();
  try {
    const { records, text, batch } = await apply();
    const note = await refreshCaches(records);
    return {
      ...writeResult(hasSupabase()),
      id: records[0].id,
      ...(records.length === 1 && { kind: records[0].kind }),
      ...(batch && { batch }),
      ...((batch || records.length > 1) && { ids: records.map((r) => r.id) }),
      display: wrapDisplay(text + note),
      performance_ms: timer.stop(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reopened = error instanceof PartlyReopenedError ? error.reopened : [];
    await refreshCaches(reopened);
    return {
      ...(reopened.length > 0 ? { ...writeResult(hasSupabase()), success: false } : notStored()),
      id: asked,
      ...(reopened.length > 0 && { ids: reopened.map((r) => r.id) }),
      error: message,
      display: wrapDisplay(
        error instanceof LifecycleError ? `Not ${verb}: ${message} (nothing stored)` : `Failed: not ${verb}. ${message}`
      ),
      performance_ms: timer.stop(),
    };
  }
}

const label = (r: StoredRecord) => `${r.kind} ${shortId(r.id)} "${r.title}"`;

export async function retireRecord(params: RetireRecordParams): Promise<RecordChangeResult> {
  return change(params.id ?? params.ids?.join(", ") ?? "", "retired", async () => {
    const evidence = params.evidence?.trim() ?? "";
    if (params.ids) {
      const found = new Map<string, StoredRecord>();
      for (const id of params.ids) {
        const record = await findRecord(id);
        found.set(record.id, record);
      }
      const records = [...found.values()];
      const next = params.replaced_by ? await findRecord(params.replaced_by) : undefined;
      const batch = await retireBatch(records, next ? { next } : { evidence });
      const why = next ? `Replaced by ${label(next)}` : `Evidence: ${evidence}`;
      return {
        records, batch,
        text: [
          `Retired ${records.length} records`, ...records.map((r) => `- ${label(r)}`), why,
          `Search still finds them. Undo all: reopen_record(batch: "${batch}")`,
        ].join("\n"),
      };
    }
    const record = await findRecord(params.id!);
    const undo = `Search still finds it. Undo: reopen_record(id: "${shortId(record.id)}")`;
    if (params.replaced_by) {
      const next = await findRecord(params.replaced_by);
      await replaceRecord(record, next);
      return { records: [record], text: `Retired ${label(record)}\nReplaced by ${label(next)}\n${undo}` };
    }
    await resolveRecord(record, evidence);
    return { records: [record], text: `Retired ${label(record)}\nEvidence: ${evidence}\n${undo}` };
  });
}

export async function reopenRecord(params: ReopenRecordParams): Promise<RecordChangeResult> {
  return change(params.id ?? params.batch ?? "", "reopened", async () => {
    if (params.batch) {
      const { records, missing } = await reopenBatch(params.batch);
      const lines = [`Reopened ${records.length} records`, ...records.map((r) => `- ${label(r)}`)];
      if (missing.length > 0) lines.push(`No longer in the store: ${missing.map(shortId).join(", ")}`);
      return { records, text: lines.join("\n") };
    }
    const record = await findRecord(params.id!);
    await reopen(record);
    return { records: [record], text: `Reopened ${label(record)}` };
  });
}
