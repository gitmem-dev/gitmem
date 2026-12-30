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
  shortId,
  LifecycleError,
  type StoredRecord,
} from "../services/record-lifecycle.js";
import type { WriteResult } from "../types/index.js";
import type { RetireRecordParams, ReopenRecordParams } from "../schemas/retire-record.js";

export interface RecordChangeResult extends WriteResult {
  id: string;
  kind?: StoredRecord["kind"];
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

async function change(
  id: string,
  verb: string,
  apply: (record: StoredRecord) => Promise<string>
): Promise<RecordChangeResult> {
  const timer = new Timer();
  try {
    const record = await findRecord(id);
    const outcome = await apply(record);
    const note = await refreshCaches([record]);
    return {
      ...writeResult(hasSupabase()),
      id: record.id,
      kind: record.kind,
      display: wrapDisplay(outcome + note),
      performance_ms: timer.stop(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...notStored(),
      id,
      error: message,
      display: wrapDisplay(
        error instanceof LifecycleError ? `Not ${verb}: ${message} (nothing stored)` : `Failed: the record was not ${verb}. ${message}`
      ),
      performance_ms: timer.stop(),
    };
  }
}

const label = (r: StoredRecord) => `${r.kind} ${shortId(r.id)} "${r.title}"`;

export async function retireRecord(params: RetireRecordParams): Promise<RecordChangeResult> {
  return change(params.id, "retired", async (record) => {
    const undo = `Search still finds it. Undo: reopen_record(id: "${shortId(record.id)}")`;
    if (params.replaced_by) {
      const next = await findRecord(params.replaced_by);
      await replaceRecord(record, next);
      return `Retired ${label(record)}\nReplaced by ${label(next)}\n${undo}`;
    }
    await resolveRecord(record, params.evidence ?? "");
    return `Retired ${label(record)}\nEvidence: ${params.evidence!.trim()}\n${undo}`;
  });
}

export async function reopenRecord(params: ReopenRecordParams): Promise<RecordChangeResult> {
  return change(params.id, "reopened", async (record) => {
    await reopen(record);
    return `Reopened ${label(record)}`;
  });
}
