/**
 * GIT-140: move records from one project to another.
 *
 * Usage: npx gitmem-mcp migrate-project --from <a> --to <b> [--match <text>] [--dry-run] [--yes]
 *        npx gitmem-mcp migrate-project --undo <file> [--dry-run] [--yes]
 *
 * A project is a tag on each record, so moving is changing the tag and nothing
 * else: no row is copied, no text is touched, nothing is embedded again.
 *
 * On Pro this changes rows in the user's database, on the free tier the JSON
 * files in the store. Both write an undo file before the first change, and the
 * free tier also keeps a copy of the files. Every count printed after a move
 * was read back from the store.
 */

import * as fs from "fs";
import * as path from "path";
import { createInterface } from "readline/promises";
import { getCache } from "../services/cache.js";
import { withLockSync } from "../services/file-lock.js";
import { getGitmemDir } from "../services/gitmem-dir.js";
import { readStoreFile } from "../services/local-file-storage.js";
import { configuredProject, DEFAULT_PROJECT } from "../services/project.js";
import { LINK_TABLE } from "../services/record-lifecycle.js";
import { supportedColumns } from "../services/store-columns.js";
import { directPatch, directQuery, isConfigured, safeInFilter } from "../services/supabase-client.js";
import { getTableName, hasSupabase } from "../services/tier.js";
import { writeWholeFileSync } from "../services/windows-files.js";

/** Rows per read. Reading goes on until an empty page, so a lower cap in the store only costs requests. */
const PAGE = 500;
/** Ids per request, to keep the URL near 4 KB. */
const ID_CHUNK = 100;
const TITLES = 10;

type Kind = "learnings" | "decisions" | "sessions" | "threads" | "links" | "docs";
type Row = Record<string, unknown> & { id: string; project?: string | null };

/** What each kind is called, and the columns `--match` and the links between records need. */
const KINDS: Record<Kind, { label: string; title?: string; refs: string[]; text: string[] }> = {
  learnings: {
    label: "learnings", title: "title", refs: [],
    text: [
      "description", "problem_context", "solution_approach", "applies_when", "counter_arguments", "keywords",
      "domain", "source_linear_issue", "why_this_matters", "action_protocol", "self_check_criteria",
    ],
  },
  decisions: {
    label: "decisions", title: "title", refs: ["session_id"],
    text: ["decision", "rationale", "alternatives_considered", "docs_affected", "linear_issue"],
  },
  sessions: {
    label: "sessions", title: "session_title", refs: [],
    text: [
      "cwd", "transcript_path", "recording_path", "linear_issue", "decisions", "open_threads",
      "closing_reflection", "rapport_summary",
    ],
  },
  threads: {
    label: "threads", title: "text", refs: ["source_session"],
    text: ["thread_id", "resolution_note", "related_issues", "domain"],
  },
  links: { label: "links between records", refs: ["subject", "object", "source_type", "source_id"], text: ["source_linear_issue"] },
  docs: { label: "indexed doc sections", refs: [], text: ["file_path"] },
};

/** One table or file of records that carry a project. `null` stands for a record without one. */
interface Store {
  kind: Kind;
  /** Set when the records are in a local file. */
  file?: string;
  read(project: string, withText: boolean): Promise<Row[]>;
  retag(ids: string[], from: string | null, to: string | null): Promise<void>;
  /** Which of these ids are in the project now. */
  idsIn(ids: string[], project: string | null): Promise<string[]>;
}

/** Records saved without a project have always counted as "default". */
const tagsOf = (project: string): Array<string | null> => (project === DEFAULT_PROJECT ? [project, null] : [project]);

// --- Pro: tables ---

const inProject = (project: string | null) => ({ project: project === null ? "is.null" : `eq.${project}` });

/** Every matching row, by walking the ids: PostgREST caps the rows of one answer, and the cap is not known here. */
async function readAll(table: string, select: string[], filters: Record<string, string>): Promise<Row[]> {
  const rows: Row[] = [];
  for (;;) {
    const last = rows[rows.length - 1];
    const page = await directQuery<Row>(table, {
      select: select.join(","),
      filters: { ...filters, ...(last && { and: `(id.gt.${last.id})` }) },
      order: "id.asc",
      limit: PAGE,
    });
    if (page.length === 0) return rows;
    rows.push(...page);
  }
}

function tableStore(kind: Kind, table: string): Store {
  const { title, refs, text } = KINDS[kind];
  return {
    kind,
    async read(project, withText) {
      // Never `select=*`: it would fetch every embedding. A text column the store lacks is left out.
      const optional = withText ? [...(await supportedColumns(table, text, true))] : [];
      const columns = ["id", "project", ...(title ? [title] : []), ...refs, ...optional];
      const rows: Row[] = [];
      for (const tag of tagsOf(project)) rows.push(...(await readAll(table, columns, inProject(tag))));
      return rows;
    },
    async retag(ids, from, to) {
      for (let i = 0; i < ids.length; i += ID_CHUNK) {
        await directPatch(table, { id: safeInFilter(ids.slice(i, i + ID_CHUNK)), ...inProject(from) }, { project: to }, "id");
      }
    },
    async idsIn(ids, project) {
      const found: string[] = [];
      for (let i = 0; i < ids.length; i += ID_CHUNK) {
        const rows = await readAll(table, ["id"], { id: safeInFilter(ids.slice(i, i + ID_CHUNK)), ...inProject(project) });
        found.push(...rows.map((r) => r.id));
      }
      return found;
    },
  };
}

// --- Free tier: files ---

function fileStore(kind: Kind, file: string): Store {
  const readRows = () => readStoreFile<Row>(file);
  const isIn = (r: Row, project: string | null) => (r.project ?? null) === project;
  return {
    kind,
    file,
    async read(project) {
      return readRows().filter((r) => typeof r?.id === "string" && tagsOf(project).some((tag) => isIn(r, tag)));
    },
    async retag(ids, from, to) {
      const wanted = new Set(ids);
      // The lock is the one LocalFileStorage takes, and the file is read again
      // inside it: what a running server saved in the meantime is kept.
      withLockSync(`${file}.lock`, () => {
        const rows = readRows().map((r) => {
          if (!wanted.has(r?.id) || !isIn(r, from)) return r;
          const { project: _old, ...rest } = r;
          return to === null ? rest : { ...r, project: to };
        });
        writeWholeFileSync(file, JSON.stringify(rows, null, 2));
      });
    },
    async idsIn(ids, project) {
      const wanted = new Set(ids);
      return readRows().filter((r) => wanted.has(r?.id) && isIn(r, project)).map((r) => r.id);
    },
  };
}

function openStores(): Store[] {
  const root = getGitmemDir();
  // A terminal does not have the variables an MCP client gives the server, so
  // what is about to be changed may not be the store the user has in mind.
  console.log(hasSupabase()
    ? "Store: your Supabase database (Pro)"
    : `Store: local files in ${root} (free tier). If you are on Pro, set the variables from your client's config in this terminal first.`);
  // The docs index is a local file on every tier.
  const docs = fileStore("docs", path.join(root, "docs-index.json"));
  if (hasSupabase()) {
    if (!isConfigured()) throw new Error("This is a Pro install, but no Supabase URL and key are set. Run: npx gitmem-mcp check");
    return [
      tableStore("learnings", getTableName("learnings")),
      tableStore("decisions", getTableName("decisions")),
      tableStore("sessions", getTableName("sessions")),
      tableStore("threads", getTableName("threads")),
      tableStore("links", LINK_TABLE),
      docs,
    ];
  }
  return [
    fileStore("learnings", path.join(root, "learnings.json")),
    fileStore("decisions", path.join(root, "decisions.json")),
    fileStore("sessions", path.join(root, "sessions.json")),
    fileStore("links", path.join(root, `${LINK_TABLE}.json`)),
    docs,
  ];
}

// --- What to move ---

type Selection = Map<Kind, Row[]>;

/** All the text in a value, however it is nested. */
function textIn(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") return Object.values(value).map(textIn).join("\n");
  return "";
}

/** Narrow the rows of a project to those `match` picks, with what belongs to them. */
export function selectMatching(rows: Selection, match: string): Selection {
  const needle = match.toLowerCase();
  // Claude Code names a transcript folder after the working directory, with dashes for slashes.
  const dashed = needle.replace(/[/\\]/g, "-");
  const has = (kind: Kind, r: Row) => {
    const { title, text } = KINDS[kind];
    const all = [...(title ? [title] : []), ...text].map((c) => textIn(r[c])).join("\n").toLowerCase();
    return all.includes(needle) || String(r.id).toLowerCase() === needle || (kind === "sessions" && textIn(r.transcript_path).toLowerCase().includes(dashed));
  };
  const picked: Selection = new Map();
  const pick = (kind: Kind, test: (r: Row) => boolean) => {
    if (rows.has(kind)) picked.set(kind, rows.get(kind)!.filter(test));
  };
  const idsOf = (kind: Kind) => new Set((picked.get(kind) ?? []).map((r) => r.id));

  pick("sessions", (r) => has("sessions", r));
  const sessions = idsOf("sessions");
  pick("learnings", (r) => has("learnings", r));
  // A session takes the decisions and threads made in it. The other way round
  // it does not: one matching decision says little about the rest of a session.
  pick("decisions", (r) => has("decisions", r) || sessions.has(String(r.session_id)));
  pick("threads", (r) => has("threads", r) || sessions.has(String(r.source_session)));
  pick("docs", (r) => has("docs", r));

  // A link goes where the record it was written for goes. For a retirement or an
  // amendment that is the older record. Its other end may stay behind: links are
  // read by id.
  const records = new Set([...idsOf("learnings"), ...idsOf("decisions"), ...idsOf("threads")]);
  const namesSession = (value: unknown) => typeof value === "string" && value.startsWith("Session: ") && sessions.has(value.slice(9));
  pick("links", (r) => {
    if (/^(lifecycle|amendment)/.test(String(r.source_type))) return records.has(String(r.object));
    if (r.source_id) return records.has(String(r.source_id));
    return namesSession(r.subject) || namesSession(r.object) || `${r.subject}\n${r.object}`.toLowerCase().includes(needle);
  });
  return picked;
}

async function select(stores: Store[], from: string, match: string | null): Promise<Selection> {
  const rows: Selection = new Map();
  for (const store of stores) rows.set(store.kind, await store.read(from, match !== null));
  return match === null ? rows : selectMatching(rows, match);
}

// --- Undo file ---

interface UndoFile {
  gitmem: "migrate-project";
  from: string;
  to: string;
  match: string | null;
  created_at: string;
  /** Ids per kind, grouped by the project they had. */
  records: Partial<Record<Kind, Array<{ project: string | null; ids: string[] }>>>;
}

function byOldProject(rows: Row[]): Array<{ project: string | null; ids: string[] }> {
  const groups = new Map<string | null, string[]>();
  for (const r of rows) {
    const old = r.project ?? null;
    if (!groups.has(old)) groups.set(old, []);
    groups.get(old)!.push(r.id);
  }
  return [...groups].map(([project, ids]) => ({ project, ids }));
}

function readUndoFile(file: string): UndoFile {
  let data: UndoFile;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    throw new Error(`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const groups = Object.entries(data?.records ?? {});
  const valid = data?.gitmem === "migrate-project" && typeof data.to === "string" && data.to !== "" && groups.every(
    ([kind, list]) => Object.hasOwn(KINDS, kind) && Array.isArray(list) && list.every(
      (g) => (g.project === null || typeof g.project === "string") && Array.isArray(g.ids) && g.ids.every((id) => typeof id === "string")
    )
  );
  if (!valid) throw new Error(`${file} is not an undo file written by migrate-project.`);
  return data;
}

// --- Output ---

const oneLine = (value: unknown) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 100 ? `${text.slice(0, 99)}…` : text || "(no title)";
};

function printSelection(selection: Selection): void {
  for (const [kind, rows] of selection) {
    const { label, title } = KINDS[kind];
    console.log(`  ${String(rows.length).padStart(6)}  ${label}`);
    if (!title) continue;
    for (const r of rows.slice(0, TITLES)) console.log(`            ${oneLine(r[title])}`);
    if (rows.length > TITLES) console.log(`            … and ${rows.length - TITLES} more`);
  }
}

interface Outcome {
  kind: Kind;
  done: number;
  asked: number;
}

/** Add up entries of the same kind: an undo handles tagged and untagged records separately. */
function perKind(parts: Outcome[]): Outcome[] {
  const sums = new Map<Kind, Outcome>();
  for (const { kind, done, asked } of parts) {
    const sum = sums.get(kind) ?? { kind, done: 0, asked: 0 };
    sums.set(kind, { kind, done: sum.done + done, asked: sum.asked + asked });
  }
  return [...sums.values()];
}

/** One line per kind of what the store holds now. Returns false if anything is missing. */
function printOutcome(outcome: Outcome[], verb: string): boolean {
  for (const { kind, done, asked } of outcome) {
    if (asked === 0) continue;
    console.log(`  ${String(done).padStart(6)}  ${KINDS[kind].label} ${verb}${done === asked ? "" : `, of ${asked}: ${asked - done} NOT ${verb}`}`);
  }
  return outcome.every(({ done, asked }) => done === asked);
}

async function confirmed(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    console.error("Nothing was changed. Run it again with --yes to go ahead.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (/^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())) return true;
  } finally {
    rl.close();
  }
  console.error("Nothing was changed.");
  return false;
}

/**
 * What the store holds after the writes, or null when it cannot be asked.
 * Usually that is the same outage that stopped the writes, so say both.
 */
async function readBack(failure: unknown, count: () => Promise<Outcome[]>): Promise<Outcome[] | null> {
  if (failure) console.error(`The store refused a write: ${describe(failure)}`);
  try {
    return await count();
  } catch (error) {
    console.error(`Could not read back what is in the store now: ${describe(error)}`);
    console.error("Some records may have been changed and others not. Running the same command again does the rest.");
    return null;
  }
}

/** Lists cached under the old project would be shown until they expire. */
async function clearResultCache(): Promise<void> {
  if (hasSupabase()) await getCache().clear();
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

// --- Commands ---

interface Options {
  dryRun: boolean;
  yes: boolean;
}

/** Returns whether everything asked for was done. */
async function move(from: string, to: string, match: string | null, { dryRun, yes }: Options): Promise<boolean> {
  const stores = openStores();
  const selection = await select(stores, from, match);
  const total = [...selection.values()].reduce((n, rows) => n + rows.length, 0);
  const scope = `project "${from}"${match === null ? "" : ` matching "${match}"`}`;
  if (total === 0) {
    console.log(`Nothing to move: no records in ${scope}.`);
    return true;
  }

  console.log(`Records in ${scope}, to move to "${to}":`);
  printSelection(selection);
  if (!hasSupabase()) console.log("  Threads have no project on the free tier: every project already shows them.");
  if (dryRun) {
    console.log("Dry run: nothing was changed.");
    return true;
  }
  if (!(await confirmed(`Move these ${total} records to "${to}"?`, yes))) return false;

  // Undo file and file copies first: if they cannot be written, nothing is changed.
  const now = new Date().toISOString();
  const folder = path.join(getGitmemDir(), "backups", `migrate-project-${now.replace(/[:.]/g, "-")}`);
  const undoPath = path.join(folder, "undo.json");
  const undo: UndoFile = { gitmem: "migrate-project", from, to, match, created_at: now, records: {} };
  for (const [kind, rows] of selection) if (rows.length > 0) undo.records[kind] = byOldProject(rows);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(undoPath, JSON.stringify(undo));
  const affected = stores.filter((s) => undo.records[s.kind]);
  for (const { file } of affected) {
    if (file) withLockSync(`${file}.lock`, () => fs.copyFileSync(file, path.join(folder, path.basename(file))));
  }

  let failure: unknown;
  try {
    for (const store of affected) {
      for (const { project, ids } of undo.records[store.kind]!) await store.retag(ids, project, to);
    }
  } catch (error) {
    // Some may have moved. Count them below rather than guess.
    failure = error;
  }
  await clearResultCache();

  console.log(`Undo file: ${undoPath}`);
  const outcome = await readBack(failure, async () => {
    const counts: Outcome[] = [];
    for (const store of affected) {
      const ids = selection.get(store.kind)!.map((r) => r.id);
      counts.push({ kind: store.kind, done: (await store.idsIn(ids, to)).length, asked: ids.length });
    }
    return counts;
  });
  if (!outcome) return false;
  console.log(`Read back from the store, now in "${to}":`);
  const complete = printOutcome(outcome, "moved");
  if (!complete) {
    console.error("NOT everything was moved. Running the same command again moves the rest.");
    return false;
  }
  if (failure) return false;

  console.log(`Sessions already open keep saving to "${from}" until they call session_start with project "${to}".`);
  if (configuredProject().project !== to) {
    console.log(`New sessions in this folder still use "${configuredProject().project}". To change that: npx gitmem-mcp init --project ${/^[\w.-]+$/.test(to) ? to : JSON.stringify(to)}`);
  }
  if (hasSupabase()) {
    console.log("Servers on other machines can show old lists for up to 10 minutes.");
    if (undo.records.docs) console.log("A server that indexed the docs itself finds them in the new project after a restart.");
  }
  console.log(`To take it back: npx gitmem-mcp migrate-project --undo ${JSON.stringify(undoPath)}`);
  return true;
}

/** Puts back the project of every listed record that is still where the move left it. */
async function undoMove(file: string, { dryRun, yes }: Options): Promise<boolean> {
  const undo = readUndoFile(file);
  const work: Array<{ store: Store; project: string | null; ids: string[]; asked: number }> = [];
  for (const store of openStores()) {
    for (const { project, ids } of undo.records[store.kind] ?? []) {
      work.push({ store, project, ids: await store.idsIn(ids, undo.to), asked: ids.length });
    }
  }
  const listed = Object.values(undo.records).flat().reduce((n, g) => n + (g?.ids.length ?? 0), 0);
  const total = work.reduce((n, w) => n + w.ids.length, 0);
  if (total === 0) {
    console.error(`Nothing to restore: none of the ${listed} records in this file is in project "${undo.to}" in this store.`);
    return false;
  }
  console.log(`Still in "${undo.to}", to put back in "${undo.from}":`);
  printOutcome(perKind(work.map((w) => ({ kind: w.store.kind, done: w.ids.length, asked: w.ids.length }))), "found");
  if (listed > total) console.log(`  ${listed - total} more have since been moved elsewhere or deleted, and are left as they are.`);
  if (dryRun) {
    console.log("Dry run: nothing was changed.");
    return true;
  }
  if (!(await confirmed(`Put these ${total} records back?`, yes))) return false;

  let failure: unknown;
  try {
    for (const w of work) if (w.ids.length > 0) await w.store.retag(w.ids, undo.to, w.project);
  } catch (error) {
    failure = error;
  }
  await clearResultCache();

  const outcome = await readBack(failure, async () => {
    const counts: Outcome[] = [];
    for (const w of work) counts.push({ kind: w.store.kind, done: (await w.store.idsIn(w.ids, w.project)).length, asked: w.ids.length });
    return counts;
  });
  if (!outcome) return false;
  console.log("Read back from the store:");
  const complete = printOutcome(perKind(outcome), "restored");
  if (!complete) console.error("NOT everything was restored. Running the same command again restores the rest.");
  return complete && !failure;
}

const USAGE = `Usage:
  npx gitmem-mcp migrate-project --from <name> --to <name> [--match <text>] [--dry-run] [--yes]
  npx gitmem-mcp migrate-project --undo <file> [--dry-run] [--yes]`;

const HELP = `Move records from one project to another. Nothing is copied or deleted, only the
project of each record changes.

${USAGE}

  --from <name>    Project to take records from. "default" is where records go
                   when nothing names a project.
  --to <name>      Project to move them to. It does not have to exist yet.
  --match <text>   Only records whose text contains this, in any case, or the
                   one record with this full ID. A session
                   also matches by its transcript path, and on the free tier by
                   its working directory. A matching session takes along the
                   decisions and threads made in it. Learnings are not tied to a
                   session, so they move only if their own text matches.
  --dry-run        Show what would move, and change nothing.
  --yes, -y        Do not ask for confirmation.
  --undo <file>    Take back an earlier move. Each move prints the file to use.
                   Records changed to another project since then are left alone.`;

export async function main(args: string[]): Promise<void> {
  const refuse = (why: string) => {
    console.error(why);
    console.error(USAGE);
    process.exitCode = 1;
  };

  // Refuse what is not understood before reading anything: a misspelt
  // --dry-run must not turn into a real run.
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["--help", "-h"].includes(arg)) return console.log(HELP);
    if (["--dry-run", "--yes", "-y"].includes(arg)) {
      flags.add(arg);
    } else if (["--from", "--to", "--match", "--undo"].includes(arg)) {
      const value = args[i + 1];
      if (arg in values) return refuse(`${arg} was given twice.`);
      if (value === undefined || value.startsWith("--") || !value.trim()) return refuse(`${arg} needs a value.`);
      values[arg] = arg === "--from" || arg === "--to" ? value.trim() : value;
      i++;
    } else {
      return refuse(`Unknown option: ${arg}`);
    }
  }
  const options = { dryRun: flags.has("--dry-run"), yes: flags.has("--yes") || flags.has("-y") };
  const { "--from": from, "--to": to, "--match": match, "--undo": undo } = values;

  if (undo !== undefined && (from ?? to ?? match) !== undefined) return refuse("--undo takes everything from the file, so it cannot be combined with --from, --to or --match.");
  if (undo === undefined && (from === undefined || to === undefined)) return refuse("--from and --to are both needed.");
  if (undo === undefined && from === to) return refuse("--from and --to are the same project.");

  try {
    const done = undo !== undefined
      ? await undoMove(path.resolve(undo), options)
      : await move(from, to, match ?? null, options);
    if (!done) process.exitCode = 1;
  } catch (error) {
    console.error(`Stopped: ${describe(error)}`);
    process.exitCode = 1;
  }
}
