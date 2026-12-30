/**
 * GIT-91: copy a project-scoped .gitmem store into the developer-scoped root.
 *
 * Before v1.0.10 gitmem stored data in <project>/.gitmem. That release moved the
 * default to ~/.gitmem and kept a cwd walk-up so existing stores were still
 * found. GIT-91 removed the walk-up: deriving the root from process.cwd() meant
 * the MCP server and the SessionStart hook — which do not share a cwd — resolved
 * different stores for one session.
 *
 * The consequence for anyone still on a pre-1.0.10 layout is that their store is
 * no longer read. On the free tier that store IS the memory (learnings.json,
 * threads.json), so "my scars vanished after an upgrade" is the experience this
 * command exists to prevent.
 *
 * Design constraints, in order of importance:
 *
 *   COPY, NEVER MOVE. The source's files are left byte-for-byte intact. If this
 *   command is wrong about anything, the user still has their data where it was.
 *   Moving would make a bad merge unrecoverable. One file is added to the source:
 *   migrated-to.json, once the copy has been checked, so session_start stops
 *   reporting a store the user dealt with (GIT-139). --dismiss adds
 *   ignore-stranded.json instead and copies nothing.
 *
 *   NEVER OVERWRITE a non-memory file. One that already exists at the
 *   destination wins; the destination is the live store.
 *
 *   MERGE THE MEMORY FILES (GIT-100). learnings.json, threads.json,
 *   decisions.json and sessions.json used to be skipped as "already exists" —
 *   so a store with ANY local memory at the destination migrated none of the
 *   project store's memory, and the report listed the user's scars under
 *   "skipped". They are now merged by record id: new ids are added; where both
 *   sides hold a record, the newer (updated_at, else resolved_at /
 *   last_touched_at / created_at) wins, the destination on a tie or when
 *   neither is dated; every loser is written to migrate-root-conflicts.json.
 *   The destination's memory files are backed up before the first write.
 *   Re-running is idempotent: nothing changes, and a conflict is logged once.
 *   A memory file that cannot be read as a list of records is reported as NOT
 *   merged — never as skipped.
 *
 *   REPORT EVERY SKIP. A silent partial migration would leave the user believing
 *   they had merged when they had not — the failure class GIT-93 was about.
 */

import * as fs from "fs";
import * as path from "path";
import {
  DISMISSED_MARKER,
  MIGRATED_MARKER,
  findStrandedProjectRoots,
  getHomeGitmemDir,
  sameDirectory,
} from "../services/gitmem-dir.js";
import { writePrivateFileSync } from "../services/private-file.js";
import { replaceFileSync } from "../services/windows-files.js";

/** Memory files merged by record id instead of skipped (GIT-100). */
export const MERGED_FILES = ["learnings.json", "threads.json", "decisions.json", "sessions.json", "knowledge_triples.json"] as const;
const CONFLICTS_FILE = "migrate-root-conflicts.json";

export interface MergeReport {
  file: string;
  added: number;
  updated: number;
  unchanged: number;
  /** Both sides held the record and the destination's was kept. */
  kept_destination: number;
  /** Conflicts written to the conflicts file by this run (already-logged ones are not repeated). */
  conflicts_logged: number;
}

interface MigrationPlan {
  source: string;
  destination: string;
  copied: string[];
  skipped: Array<{ file: string; reason: string }>;
  merged: MergeReport[];
  /** Memory files that could not be merged. Never silently skipped. */
  failed: Array<{ file: string; reason: string }>;
  /** Where the destination's memory files were backed up, when anything was written. */
  backup?: string;
  conflicts_file?: string;
  /** migrated-to.json in the source, when this run wrote it (GIT-139). */
  marker?: string;
  /** Why the source was not marked although no file failed. */
  marker_error?: string;
}

type MemoryRecord = Record<string, unknown> & { id: string };

interface ConflictEntry {
  file: string;
  id: string;
  kept: "destination" | "source";
  kept_timestamp: string | null;
  lost_timestamp: string | null;
  lost_record: unknown;
  logged_at: string;
}

const RECENCY_FIELDS = ["updated_at", "resolved_at", "last_touched_at", "created_at"] as const;

function recency(r: MemoryRecord): { at: number | null; raw: string | null } {
  for (const f of RECENCY_FIELDS) {
    const v = r[f];
    if (typeof v === "string") {
      const at = Date.parse(v);
      if (Number.isFinite(at)) return { at, raw: v };
    }
  }
  return { at: null, raw: null };
}

/** Key-order-independent JSON, so re-serialized records compare equal. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

function readRecords(file: string): { ok: true; records: MemoryRecord[] } | { ok: false; reason: string } {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (e) {
    return { ok: false, reason: `unreadable JSON (${e instanceof Error ? e.message : String(e)})` };
  }
  if (!Array.isArray(data)) return { ok: false, reason: "not a list of records" };
  const bad = data.findIndex((r) => !r || typeof r !== "object" || typeof (r as { id?: unknown }).id !== "string");
  if (bad !== -1) return { ok: false, reason: `record ${bad} has no string id` };
  return { ok: true, records: data as MemoryRecord[] };
}

interface PlannedMerge {
  report: MergeReport;
  merged: MemoryRecord[];
  conflicts: Omit<ConflictEntry, "logged_at">[];
  changed: boolean;
}

/** Merge source into destination by id. Pure: returns the result, writes nothing. */
function planMerge(file: string, dest: MemoryRecord[], src: MemoryRecord[]): PlannedMerge {
  const report: MergeReport = { file, added: 0, updated: 0, unchanged: 0, kept_destination: 0, conflicts_logged: 0 };
  const conflicts: Omit<ConflictEntry, "logged_at">[] = [];
  const merged = dest.slice();
  const index = new Map(merged.map((r, i) => [r.id, i]));

  for (const s of src) {
    const i = index.get(s.id);
    if (i === undefined) {
      index.set(s.id, merged.length);
      merged.push(s);
      report.added++;
      continue;
    }
    const d = merged[i];
    if (stable(d) === stable(s)) { report.unchanged++; continue; }
    const rd = recency(d), rs = recency(s);
    const sourceNewer = rs.at !== null && (rd.at === null || rs.at > rd.at);
    if (sourceNewer) {
      merged[i] = s;
      report.updated++;
      conflicts.push({ file, id: s.id, kept: "source", kept_timestamp: rs.raw, lost_timestamp: rd.raw, lost_record: d });
    } else {
      report.kept_destination++;
      conflicts.push({ file, id: s.id, kept: "destination", kept_timestamp: rd.raw, lost_timestamp: rs.raw, lost_record: s });
    }
  }
  return { report, merged, conflicts, changed: report.added > 0 || report.updated > 0 };
}

/**
 * Project-scoped roots holding live state. Delegates to the shared detector so
 * this command and the session_start notice can never disagree about what
 * counts as a store worth migrating.
 */
export function findProjectRoots(): string[] {
  return findStrandedProjectRoots();
}

const isPerInstall = (relative: string, name: string) =>
  relative === "" &&
  ["cache", "license-cache.json", "backups", "hook-state", CONFLICTS_FILE, MIGRATED_MARKER, DISMISSED_MARKER].includes(name);

const isMergedFile = (relative: string, name: string) =>
  relative === "" && (MERGED_FILES as readonly string[]).includes(name);

/**
 * Walk `from`, planning (and unless dryRun, performing) the copy of every
 * non-memory file that does not exist at `to`. Memory files present on both
 * sides are collected for merging instead.
 */
function walk(
  from: string,
  to: string,
  plan: MigrationPlan,
  dryRun: boolean,
  toMerge: string[],
  relative = ""
): void {
  if (!dryRun) fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const rel = relative ? path.join(relative, entry.name) : entry.name;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);

    // Caches and license state are per-install, not memory. Copying them would
    // move a license binding between roots, which is not this command's job.
    // Backups and the conflicts log belong to the root they were written in.
    if (isPerInstall(relative, entry.name)) {
      plan.skipped.push({ file: rel, reason: "per-install state, not memory" });
      continue;
    }

    if (entry.isDirectory()) {
      walk(src, dst, plan, dryRun, toMerge, rel);
      continue;
    }
    if (fs.existsSync(dst)) {
      if (isMergedFile(relative, entry.name)) {
        toMerge.push(entry.name);
      } else {
        plan.skipped.push({ file: rel, reason: "already exists in destination" });
      }
      continue;
    }
    if (!dryRun) {
      if (relative === "" && entry.name === "config.json") {
        // copyFileSync gives the copy the source's mode, usually 0644, and config.json
        // holds credentials: create it owner-only instead. The bytes are copied as a
        // Buffer, so the copy is identical. (license-cache.json is per-install and
        // never copied, see above.)
        const { tightenError } = writePrivateFileSync(dst, fs.readFileSync(src));
        if (tightenError) {
          console.error(`Could not restrict ${dst} to your user account (${tightenError}). Run: chmod 600 ${dst}`);
        }
      } else {
        fs.copyFileSync(src, dst);
      }
    }
    plan.copied.push(rel);
  }
}

function loadConflicts(file: string): ConflictEntry[] {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

const conflictKey = (c: Omit<ConflictEntry, "logged_at">) => `${c.file}\n${c.id}\n${stable(c.lost_record)}`;

/**
 * GIT-139: read back what this run reports before calling the source migrated.
 * Returns the first thing that did not arrive, or null.
 */
function findMissing(plan: MigrationPlan): string | null {
  for (const rel of plan.copied) {
    try {
      const original = fs.readFileSync(path.join(plan.source, rel));
      const copy = fs.readFileSync(path.join(plan.destination, rel));
      if (!original.equals(copy)) return `${rel} differs from its copy`;
    } catch (e) {
      return `${rel} could not be read back (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  for (const { file } of plan.merged) {
    const d = readRecords(path.join(plan.destination, file));
    const s = readRecords(path.join(plan.source, file));
    if (!d.ok || !s.ok) return `${file} could not be read back`;
    const ids = new Set(d.records.map((r) => r.id));
    const lost = s.records.filter((r) => !ids.has(r.id)).length;
    if (lost > 0) return `${lost} record(s) of ${file} are not in the destination`;
  }
  return null;
}

/** Copy or merge a store, then mark the source once everything arrived (GIT-139). */
export function migrateRoot(source: string, destination: string, dryRun: boolean): MigrationPlan {
  const plan = copyAndMerge(source, destination, dryRun);
  if (dryRun || plan.failed.length > 0) return plan;

  const missing = findMissing(plan);
  if (missing) return { ...plan, marker_error: missing };

  const marker = path.join(source, MIGRATED_MARKER);
  const total = (k: "added" | "updated" | "unchanged" | "kept_destination") =>
    plan.merged.reduce((n, m) => n + m[k], 0);
  try {
    writeMarker(marker, {
      migrated_to: destination,
      migrated_at: new Date().toISOString(),
      files_copied: plan.copied.length,
      files_skipped: plan.skipped.length,
      records_merged: {
        added: total("added"),
        updated: total("updated"),
        unchanged: total("unchanged"),
        kept_destination: total("kept_destination"),
      },
    });
    return { ...plan, marker };
  } catch (e) {
    return { ...plan, marker_error: `${MIGRATED_MARKER} could not be written (${e instanceof Error ? e.message : String(e)})` };
  }
}

/** GIT-139: stop reporting a project store without copying it. Returns the marker's path. */
export function dismissRoot(source: string): string {
  const marker = path.join(source, DISMISSED_MARKER);
  writeMarker(marker, { dismissed_at: new Date().toISOString() });
  return marker;
}

function writeMarker(file: string, content: Record<string, unknown>): void {
  fs.writeFileSync(file, JSON.stringify(content, null, 2) + "\n");
}

function copyAndMerge(source: string, destination: string, dryRun: boolean): MigrationPlan {
  const plan: MigrationPlan = { source, destination, copied: [], skipped: [], merged: [], failed: [] };
  const toMerge: string[] = [];

  // Walk the same tree either way, so --dry-run reports the real plan rather
  // than a guess at one.
  walk(source, destination, plan, dryRun, toMerge);

  // Memory files on both sides: merge by record id (GIT-100).
  const planned: Array<PlannedMerge & { name: string }> = [];
  for (const name of toMerge) {
    const d = readRecords(path.join(destination, name));
    const s = readRecords(path.join(source, name));
    if (!d.ok || !s.ok) {
      const reason = !d.ok ? `destination ${d.reason}` : `source ${(s as { reason: string }).reason}`;
      plan.failed.push({ file: name, reason: `NOT merged: ${reason}` });
      continue;
    }
    planned.push({ name, ...planMerge(name, d.records, s.records) });
  }

  const conflictsPath = path.join(destination, CONFLICTS_FILE);
  const logged = loadConflicts(conflictsPath);
  const seen = new Set(logged.map(conflictKey));
  const newConflicts: ConflictEntry[] = [];
  const now = new Date().toISOString();
  for (const p of planned) {
    for (const c of p.conflicts) {
      const k = conflictKey(c);
      if (seen.has(k)) continue;
      seen.add(k);
      newConflicts.push({ ...c, logged_at: now });
      p.report.conflicts_logged++;
    }
    plan.merged.push(p.report);
  }
  if (newConflicts.length > 0 || logged.length > 0) plan.conflicts_file = conflictsPath;

  const writes = planned.filter((p) => p.changed);
  if (dryRun || (writes.length === 0 && newConflicts.length === 0)) return plan;

  // Back up the destination's memory files before the first write.
  if (writes.length > 0) {
    const backup = path.join(destination, "backups", `migrate-root-${now.replace(/[:.]/g, "-")}`);
    fs.mkdirSync(backup, { recursive: true });
    for (const name of MERGED_FILES) {
      const f = path.join(destination, name);
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(backup, name));
    }
    plan.backup = backup;
  }

  for (const p of writes) {
    const target = path.join(destination, p.name);
    const tmpFile = `${target}.migrate-${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(p.merged, null, 2));
    replaceFileSync(tmpFile, target);
  }
  if (newConflicts.length > 0) {
    fs.writeFileSync(conflictsPath, JSON.stringify([...logged, ...newConflicts], null, 2));
  }
  return plan;
}

const USAGE = "Usage: npx gitmem-mcp migrate-root [--from <path to a .gitmem>] [--dry-run | --dismiss]";

function refuse(why: string): void {
  console.error(why);
  console.error(USAGE);
  process.exitCode = 1;
}

export function main(args: string[]): void {
  // Refuse what is not understood before touching anything: a misspelt
  // --dismiss would otherwise copy in the store the user wanted left out.
  let explicit: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run" || args[i] === "--dismiss") continue;
    if (args[i] !== "--from") return refuse(`Unknown option: ${args[i]}`);
    if (!args[i + 1] || args[i + 1].startsWith("--")) return refuse("--from needs a path.");
    explicit = args[++i];
  }
  const dryRun = args.includes("--dry-run");
  const dismiss = args.includes("--dismiss");
  if (dryRun && dismiss) return refuse("--dismiss copies nothing, so it cannot be combined with --dry-run.");

  // Must come from the resolver the server uses, not os.homedir() directly.
  // GITMEM_HOME relocates the developer-scoped root, and computing the
  // destination independently sent this command to a different store than the
  // one gitmem reads — under a GITMEM_HOME override it copied into the real
  // ~/.gitmem instead. A migration tool that writes somewhere the product does
  // not read is worse than no tool.
  const home = getHomeGitmemDir();

  const sources = explicit ? [path.resolve(explicit)] : findProjectRoots();

  if (sources.length === 0) {
    console.log("No project-scoped .gitmem store found above the current directory.");
    console.log(`Nothing to migrate — ${home} is already the store gitmem reads.`);
    return;
  }

  if (sources.length > 1) {
    console.log(`Found ${sources.length} project-scoped stores:\n`);
    sources.forEach((s) => console.log(`  ${s}`));
    console.log(`\n${dismiss ? "Dismiss" : "Migrate"} them one at a time so each result is reviewable:`);
    console.log(`  npx gitmem-mcp migrate-root ${dismiss ? "--dismiss " : ""}--from ${sources[0]}`);
    return;
  }

  const source = sources[0];

  if (dismiss) {
    const readRoots = [home, ...(process.env.GITMEM_DIR ? [process.env.GITMEM_DIR] : [])];
    if (readRoots.some((r) => sameDirectory(source, r))) {
      console.log(`${source} is the store gitmem reads. There is nothing to dismiss.`);
      return;
    }
    try {
      const marker = dismissRoot(source);
      console.log(`gitmem will no longer report ${source}.`);
      console.log(`Nothing was copied, and its memory is still not read. To undo, delete ${marker}`);
      console.log(`To copy it in later: npx gitmem-mcp migrate-root --from ${source}`);
    } catch (e) {
      console.error(`Could not dismiss ${source}: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (sameDirectory(source, home)) { // GIT-107: symlinks, /var vs /private/var
    console.log(`Source and destination are the same (${home}). Nothing to do.`);
    return;
  }

  console.log(`${dryRun ? "Would copy" : "Copying"} gitmem store`);
  console.log(`  from: ${source}`);
  console.log(`    to: ${home}\n`);

  const plan = migrateRoot(source, home, dryRun);

  console.log(`${plan.copied.length} file(s) ${dryRun ? "would be " : ""}copied.`);
  if (plan.merged.length > 0) {
    console.log(`${plan.merged.length} memory file(s) ${dryRun ? "would be " : ""}merged by record id:`);
    for (const m of plan.merged) {
      console.log(
        `  ${m.file} — ${m.added} added, ${m.updated} updated from the source, ${m.unchanged} unchanged, ` +
        `${m.kept_destination} kept from the destination` +
        (m.conflicts_logged > 0 ? `, ${m.conflicts_logged} conflict(s) ${dryRun ? "would be " : ""}logged` : "")
      );
    }
  }
  if (plan.failed.length > 0) {
    console.log(`${plan.failed.length} memory file(s) NOT merged — fix these and re-run:`);
    for (const f of plan.failed) console.log(`  ${f.file} — ${f.reason}`);
    process.exitCode = 1;
  }
  if (plan.backup) console.log(`Destination memory files backed up to ${plan.backup}`);
  if (plan.conflicts_file) console.log(`Conflicting records (the version not kept) are in ${plan.conflicts_file}`);
  if (plan.skipped.length > 0) {
    console.log(`${plan.skipped.length} skipped:`);
    for (const s of plan.skipped) console.log(`  ${s.file} — ${s.reason}`);
  }

  console.log(
    `\nNo existing file in the source was changed. ${source} is still intact — verify the result ` +
    `before deleting anything.`
  );
  if (plan.marker) {
    console.log(`Added ${plan.marker}, so gitmem stops reporting this store as unread.`);
  } else if (plan.marker_error) {
    console.log(`Not marked as migrated, so gitmem keeps reporting this store: ${plan.marker_error}`);
    process.exitCode = 1;
  }
  if (dryRun) console.log("\nRe-run without --dry-run to apply.");
}
