/**
 * GIT-140: moving records between projects.
 *
 * Pro runs against a stand-in for PostgREST that caps every answer, refuses
 * columns the v1.8.0 schema does not have, and can lose or refuse writes. The
 * same command against real stores is in tests/e2e/git-140-migrate-project.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

vi.hoisted(() => {
  // Read once, when supabase-client.ts is loaded.
  process.env.SUPABASE_URL = "http://store.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
});

import { main } from "../../../src/commands/migrate-project.js";
import { getRetirements } from "../../../src/services/record-lifecycle.js";
import { resetStoreColumnCache } from "../../../src/services/store-columns.js";
import { getLocalFileStorage, resetLocalFileStorage } from "../../../src/services/local-file-storage.js";
import { resetCache } from "../../../src/services/cache.js";
import { resetStorage } from "../../../src/services/storage.js";
import { resetTier } from "../../../src/services/tier.js";

type Row = Record<string, unknown> & { id: string };
const SCHEMA = fs.readFileSync(path.join(__dirname, "../../fixtures/schema/setup-v1.8.0.sql"), "utf-8");
const columnsOf = (table: string) => {
  const body = SCHEMA.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`))![1];
  return new Set([...body.matchAll(/^ {2}([a-z_]+) /gm)].map((m) => m[1]));
};

let root: string;
let tables: Record<string, Row[]>;
let requests: Array<{ method: string; url: URL; body?: unknown }>;
let out: string;
/** Called for each PATCH with the rows it matches; returns those the store really changes. */
let onPatch: (rows: Row[]) => Row[];

const uuid = (n: number) => `${n.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
const CAP = 7;

const fakeFetch = async (input: string, init: { method?: string; body?: string } = {}) => {
  const url = new URL(input);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(init.body) : undefined;
  requests.push({ method, url, body });
  const answer = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
  const table = url.pathname.replace("/rest/v1/", "");
  if (url.host !== "store.invalid" || !tables[table]) return answer(404, { code: "PGRST205", message: "no such table" });

  const params = [...url.searchParams].filter(([k]) => !["select", "order", "limit"].includes(k));
  const select = url.searchParams.get("select")?.split(",") ?? ["*"];
  for (const column of [...select, ...params.map(([k]) => k), ...Object.keys(body ?? {})]) {
    if (!["*", "and"].includes(column) && !columnsOf(table).has(column)) {
      return answer(400, { code: "42703", message: `column ${column} does not exist` });
    }
  }
  let rows = tables[table].filter((r) => params.every(([key, value]) => {
    if (key === "and") return r.id > value.match(/^\(id\.gt\.(.+)\)$/)![1];
    if (value === "is.null") return r[key] == null;
    if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(String(r[key]));
    return r[key] != null && `eq.${r[key]}` === value;
  }));
  if (method === "PATCH") {
    rows = onPatch(rows);
    rows.forEach((r) => Object.assign(r, body));
  }
  if (url.searchParams.get("order") === "id.asc") rows.sort((a, b) => (a.id < b.id ? -1 : 1));
  const limit = Math.min(CAP, Number(url.searchParams.get("limit") ?? Infinity));
  return answer(200, rows.slice(0, limit).map((r) => Object.fromEntries(
    (select.includes("*") ? Object.keys(r) : select).map((c) => [c, r[c] ?? null])
  )));
};

async function run(...args: string[]): Promise<number> {
  out = "";
  process.exitCode = undefined;
  await main(args);
  const code = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  return code;
}
const undoFile = () => out.match(/Undo file: (.*)/)![1];
const projects = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.id, r.project ?? null]));
const patches = () => requests.filter((r) => r.method === "PATCH");
const localFile = (name: string) => path.join(root, name);
const readLocal = (name: string): Row[] => JSON.parse(fs.readFileSync(localFile(name), "utf-8"));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-migrate-project-"));
  vi.stubEnv("GITMEM_DIR", root);
  vi.stubEnv("GITMEM_CACHE_DIR", path.join(root, "cache"));
  vi.stubEnv("GITMEM_TIER", "pro");
  vi.stubEnv("GITMEM_TABLE_PREFIX", "");
  resetTier();
  resetStorage();
  resetCache();
  resetLocalFileStorage();
  resetStoreColumnCache();
  tables = { gitmem_learnings: [], gitmem_decisions: [], gitmem_sessions: [], gitmem_threads: [], knowledge_triples: [] };
  requests = [];
  onPatch = (rows) => rows;
  vi.stubGlobal("fetch", fakeFetch);
  for (const method of ["log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...a: unknown[]) => { out += a.join(" ") + "\n"; });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetTier();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("what is refused before anything is read", () => {
  it.each([
    [["--from", "a", "--to", "a"], "same project"],
    [["--from", " a", "--to", "a "], "same project"],
    [["--from", "a"], "both needed"],
    [["--from", "", "--to", "b"], "--from needs a value"],
    [["--from", "a", "--to", "  "], "--to needs a value"],
    [["--from", "a", "--to", "--yes"], "--to needs a value"],
    [["--from", "a", "--to", "b", "--match", ""], "--match needs a value"],
    [["--from", "a", "--to", "b", "--dryrun", "--yes"], "Unknown option: --dryrun"],
    [["--from", "a", "--from", "c", "--to", "b"], "given twice"],
    [["--undo", "x", "--to", "b"], "cannot be combined"],
  ])("%j", async (args, why) => {
    expect(await run(...args)).toBe(1);
    expect(out).toContain(why);
    expect(requests).toHaveLength(0);
  });

  it("a run without --yes and without a terminal to ask in changes nothing", async () => {
    tables.gitmem_learnings = [{ id: uuid(1), title: "one", project: "a" }];
    vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY: false } as unknown as typeof process.stdin);
    expect(await run("--from", "a", "--to", "b")).toBe(1);
    expect(out).toContain("--yes");
    expect(patches()).toHaveLength(0);
    expect(fs.existsSync(localFile("backups"))).toBe(false);
  });
});

describe("Pro", () => {
  /** 250 learnings in default, every third without a project, and records of the other kinds. */
  const fill = () => {
    tables.gitmem_learnings = Array.from({ length: 250 }, (_, i) => ({
      id: uuid(i + 1), title: `lesson ${i + 1}`, project: i % 3 ? "default" : null, embedding: "[0.1]",
    }));
    tables.gitmem_learnings.push({ id: uuid(900), title: "elsewhere", project: "other" });
    tables.gitmem_sessions = [{ id: uuid(1000), session_title: "work", project: "default" }];
    tables.gitmem_decisions = [{ id: uuid(1001), title: "choice", project: "default", session_id: uuid(1000) }];
    tables.gitmem_threads = [{ id: uuid(1002), thread_id: "t-1", text: "to do", project: "default" }];
    tables.knowledge_triples = [{ id: uuid(1003), subject: "a", object: "b", project: "default" }];
  };

  it("a dry run prints counts and the first ten titles, and writes nothing", async () => {
    fill();
    expect(await run("--from", "default", "--to", "api", "--dry-run")).toBe(0);
    expect(out).toMatch(/250 {2}learnings/);
    expect(out.match(/lesson \d+\n/g)).toHaveLength(10);
    expect(out).toContain("240 more");
    expect(out).toContain("nothing was changed");
    expect(patches()).toHaveLength(0);
    expect(fs.existsSync(localFile("backups"))).toBe(false);
  });

  it("moves every kind past the row cap, changing only the project, and --undo puts back what each had", async () => {
    fill();
    const before = structuredClone(tables);
    expect(await run("--from", "default", "--to", "api", "--yes")).toBe(0);
    expect(out).toMatch(/250 {2}learnings moved\n/);
    for (const [name, rows] of Object.entries(tables)) {
      const elsewhere = name === "gitmem_learnings" ? [uuid(900)] : [];
      expect(rows.filter((r) => r.project !== "api").map((r) => r.id), name).toEqual(elsewhere);
    }
    // Nothing is embedded, and no embedding is fetched or sent.
    expect(requests.every((r) => r.url.host === "store.invalid")).toBe(true);
    expect(requests.every((r) => /^(id|column)/.test(r.url.searchParams.get("select")!) && !r.url.search.includes("embedding"))).toBe(true);
    expect(patches().every((p) => JSON.stringify(p.body) === '{"project":"api"}')).toBe(true);

    const file = undoFile();
    expect(await run("--undo", file, "--dry-run")).toBe(0);
    expect(tables.gitmem_sessions[0].project).toBe("api");
    expect(await run("--undo", file, "--yes")).toBe(0);
    expect(tables).toEqual(before);
  });

  it("--undo leaves alone what has been moved on since", async () => {
    tables.gitmem_learnings = [1, 2].map((n) => ({ id: uuid(n), title: `l${n}`, project: "a" }));
    await run("--from", "a", "--to", "b", "--yes");
    const file = undoFile();
    tables.gitmem_learnings[1].project = "c";
    expect(await run("--undo", file, "--yes")).toBe(0);
    expect(out).toContain("1 more have since been moved");
    expect(projects(tables.gitmem_learnings)).toEqual({ [uuid(1)]: "a", [uuid(2)]: "c" });
    expect(await run("--undo", file, "--yes")).toBe(1);
    expect(out).toContain("Nothing to restore");
  });

  it("a file that is not an undo file is refused", async () => {
    fs.writeFileSync(localFile("x.json"), JSON.stringify({ gitmem: "migrate-project", to: "b", records: { users: [] } }));
    expect(await run("--undo", localFile("x.json"), "--yes")).toBe(1);
    expect(out).toContain("not an undo file");
    expect(requests).toHaveLength(0);
  });

  it("counts what the store holds afterwards, and fails when it lost a write", async () => {
    tables.gitmem_learnings = [1, 2, 3].map((n) => ({ id: uuid(n), title: `l${n}`, project: "a" }));
    onPatch = (rows) => { rows[0] && Object.assign(rows[0], { project: "a" }); return rows.slice(1); };
    expect(await run("--from", "a", "--to", "b", "--yes")).toBe(1);
    expect(out).toContain("2  learnings moved, of 3: 1 NOT moved");
    expect(out).toContain("NOT everything was moved");
  });

  it("reports what did move when the store refuses halfway, and can be run again", async () => {
    tables.gitmem_learnings = Array.from({ length: 150 }, (_, i) => ({ id: uuid(i + 1), title: "l", project: "a" }));
    let calls = 0;
    onPatch = (rows) => { if (++calls === 2) throw new Error("connection lost"); return rows; };
    expect(await run("--from", "a", "--to", "b", "--yes")).toBe(1);
    expect(out).toContain("100  learnings moved, of 150");
    expect(out).toContain("connection lost");
    expect(fs.existsSync(undoFile())).toBe(true);
    expect(await run("--from", "a", "--to", "b", "--yes")).toBe(0);
    expect(out).toMatch(/ 50 {2}learnings moved\n/);
  });

  it("uses a custom table prefix", async () => {
    vi.stubEnv("GITMEM_TABLE_PREFIX", "acme_");
    await run("--from", "a", "--to", "b", "--dry-run");
    const asked = requests.map((r) => r.url.pathname.split("/").pop());
    expect(asked[0]).toBe("acme_learnings");
  });

  describe("--match", () => {
    const S = uuid(10), OTHER = uuid(11);
    beforeEach(() => {
      const row = (n: number, extra: object) => ({ id: uuid(n), project: "default", ...extra });
      tables.gitmem_sessions = [
        row(10, { session_title: "Deploy", transcript_path: "/u/.claude/projects/-u-code-billing/x.jsonl" }),
        row(11, { session_title: "Unrelated" }),
      ];
      tables.gitmem_learnings = [
        row(20, { title: "Retry webhooks", keywords: ["Code/Billing"] }),
        row(21, { title: "Replacement of the first" }),
        row(22, { title: "Not about it" }),
      ];
      tables.gitmem_decisions = [
        row(30, { title: "Made in the session", session_id: S }),
        row(31, { title: "x", rationale: "because of code/billing", session_id: OTHER }),
        row(32, { title: "Neither", session_id: OTHER }),
      ];
      tables.gitmem_threads = [
        row(40, { thread_id: "t-1", text: "from the session", source_session: S }),
        row(41, { thread_id: "t-2", text: "neither" }),
      ];
      const link = (n: number, subject: string, object: string, extra: object = {}) => row(n, { subject, object, predicate: "supersedes", ...extra });
      tables.knowledge_triples = [
        link(50, uuid(21), uuid(20), { source_type: "lifecycle", event_time: "2026-01-01" }), // retired record moves
        link(51, uuid(20), uuid(22), { source_type: "lifecycle", event_time: "2026-01-01" }), // only the replacement moves
        link(52, "Decision: Made in the session", "Issue: X", { source_type: "decision", source_id: uuid(30) }),
        link(53, "Decision: Neither", "Doc: code/billing", { source_type: "decision", source_id: uuid(32) }),
        link(54, `Session: ${S}`, "Thread: gone"),
        link(55, `Session: ${OTHER}`, "Thread: gone"),
        link(56, `Amended by ${uuid(32)}: a part`, uuid(30), { source_type: "amendment" }), // the amended decision moves
        link(57, `Amended by ${uuid(30)}: a part`, uuid(32), { source_type: "amendment" }), // only the later one moves
      ];
    });

    it("moves matching records, what was made in a matching session, and the links of both", async () => {
      expect(await run("--from", "default", "--to", "billing", "--match", "code/billing", "--yes")).toBe(0);
      const moved = Object.values(tables).flat().filter((r) => r.project === "billing").map((r) => r.id).sort();
      expect(moved).toEqual([10, 20, 30, 31, 40, 50, 52, 54, 56].map(uuid).sort());
    });

    it("a retirement stays readable when its two records end up in different projects", async () => {
      const ids = [uuid(20), uuid(22)];
      const before = await getRetirements(ids);
      await run("--from", "default", "--to", "billing", "--match", "code/billing", "--yes");
      expect(await getRetirements(ids)).toEqual(before);
      expect(before.get(uuid(20))!.replaced_by).toBe(uuid(21));
      expect(before.get(uuid(22))!.replaced_by).toBe(uuid(20));
    });

    it("a full ID picks that one record", async () => {
      expect(await run("--from", "default", "--to", "billing", "--match", uuid(22), "--yes")).toBe(0);
      expect(tables.gitmem_learnings.filter((r) => r.project === "billing").map((r) => r.id)).toEqual([uuid(22)]);
    });

    it("says so when nothing matches", async () => {
      expect(await run("--from", "default", "--to", "billing", "--match", "zzz", "--yes")).toBe(0);
      expect(out).toContain("Nothing to move");
      expect(patches()).toHaveLength(0);
    });
  });
});

describe("a store that stops answering", () => {
  beforeEach(() => {
    tables.gitmem_learnings = [1, 2].map((n) => ({ id: uuid(n), title: `L${n}`, project: "default" }));
  });

  it("after the first write: says what failed, and that some may have moved", async () => {
    let down = false;
    vi.stubGlobal("fetch", async (input: string, init: { method?: string; body?: string } = {}) => {
      down ||= init.method === "PATCH";
      if (down) throw new Error("network is gone");
      return fakeFetch(input, init);
    });
    expect(await run("--from", "default", "--to", "api", "--yes")).toBe(1);
    expect(out).toMatch(/Undo file: .*undo\.json/);
    expect(out).toMatch(/refused a write: network is gone[\s\S]*Could not read back[\s\S]*same command again/);
  });

  it("while asking which columns it has: stops, rather than match on fewer", async () => {
    vi.stubGlobal("fetch", async (input: string, init: { method?: string; body?: string } = {}) =>
      new URL(input).searchParams.get("select")?.includes("transcript_path")
        ? new Response("{}", { status: 503 })
        : fakeFetch(input, init));
    expect(await run("--from", "default", "--to", "api", "--match", "billing", "--yes")).toBe(1);
    expect(out).toContain("did not answer which columns gitmem_sessions has");
    expect(patches()).toHaveLength(0);
  });
});

describe("free tier", () => {
  beforeEach(() => {
    vi.stubEnv("GITMEM_TIER", "free");
    resetTier();
    const write = (name: string, rows: unknown) => fs.writeFileSync(localFile(name), JSON.stringify(rows));
    write("learnings.json", [
      { id: "l1", title: "Untagged, from an old version" },
      { id: "l2", title: "Tagged", project: "default" },
      { id: "l3", title: "Elsewhere", project: "other" },
    ]);
    write("sessions.json", [{ id: "s1", session_title: "Interactive Session", project: "default", cwd: "/home/me/code/billing" }]);
    write("decisions.json", [{ id: "d1", title: "Choice", project: "default", session_id: "s1" }]);
    write("docs-index.json", [{ id: "c1", file_path: "guide.md", project: "default" }]);
    write("threads.json", [{ id: "t-1", text: "to do" }]);
  });
  const all = () => ["learnings", "sessions", "decisions", "docs-index", "threads"].flatMap((n) => readLocal(`${n}.json`));

  it("moves the records in the files, keeps a copy of each file, and --undo puts them back", async () => {
    const before = all();
    expect(await run("--from", "default", "--to", "api", "--yes")).toBe(0);
    expect(requests).toHaveLength(0);
    expect(projects(all())).toEqual({ l1: "api", l2: "api", l3: "other", s1: "api", d1: "api", c1: "api", "t-1": null });
    expect(out).toContain("Threads have no project");
    const copies = path.dirname(undoFile());
    expect(JSON.parse(fs.readFileSync(path.join(copies, "learnings.json"), "utf-8"))).toEqual(before.slice(0, 3));
    expect(fs.readdirSync(copies).sort()).toEqual(["decisions.json", "docs-index.json", "learnings.json", "sessions.json", "undo.json"]);
    expect(fs.readdirSync(root).filter((f) => /tmp|lock/.test(f))).toEqual([]);

    expect(await run("--undo", undoFile(), "--yes")).toBe(0);
    expect(all()).toEqual(before);
  });

  it("--match finds a session by its working directory and takes its decisions", async () => {
    expect(await run("--from", "default", "--to", "billing", "--match", "code/billing", "--yes")).toBe(0);
    expect(projects(all())).toMatchObject({ l1: null, l2: "default", s1: "billing", d1: "billing", c1: "default" });
  });

  it("a linked file stays a link and keeps its permissions, and an empty one is no obstacle", async () => {
    const synced = localFile("synced.json");
    fs.renameSync(localFile("learnings.json"), synced);
    fs.chmodSync(synced, 0o600);
    fs.symlinkSync(synced, localFile("learnings.json"));
    fs.writeFileSync(localFile("decisions.json"), "");
    expect(await run("--from", "default", "--to", "api", "--yes")).toBe(0);
    expect(fs.lstatSync(localFile("learnings.json")).isSymbolicLink()).toBe(true);
    expect(projects(readLocal("synced.json")).l2).toBe("api");
    if (process.platform !== "win32") expect(fs.statSync(synced).mode & 0o777).toBe(0o600);
  });

  it("says which store it changes", async () => {
    await run("--from", "default", "--to", "api", "--dry-run");
    expect(out).toContain(`local files in ${root} (free tier)`);
  });

  it("a file that cannot be read stops it before anything is written", async () => {
    fs.writeFileSync(localFile("decisions.json"), "{ broken");
    expect(await run("--from", "default", "--to", "api", "--yes")).toBe(1);
    expect(out).toContain("Stopped");
    expect(projects(readLocal("learnings.json")).l2).toBe("default");
    expect(fs.existsSync(localFile("backups"))).toBe(false);
  });

  /** Another process in the middle of adding a record: it has the lock and has not written yet. */
  const otherWriter = async () => {
    const file = localFile("learnings.json");
    const child = spawn(process.execPath, ["-e", `
      const fs = require("fs"), file = ${JSON.stringify(file)};
      const rows = JSON.parse(fs.readFileSync(file, "utf-8"));
      fs.writeFileSync(file + ".lock", JSON.stringify({ pid: process.pid, hostname: "x", acquired_at: new Date().toISOString() }), { flag: "wx" });
      console.log("held");
      setTimeout(() => {
        rows.push({ id: "l4", title: "Saved meanwhile", project: "default" });
        fs.writeFileSync(file, JSON.stringify(rows));
        fs.unlinkSync(file + ".lock");
      }, 300);
    `]);
    await new Promise((resolve) => child.stdout.once("data", resolve));
  };

  it("keeps a record another server is saving at that moment", async () => {
    await otherWriter();
    expect(await run("--from", "default", "--to", "api", "--yes")).toBe(0);
    expect(projects(readLocal("learnings.json"))).toEqual({ l1: "api", l2: "api", l3: "other", l4: "default" });
  });

  it("a server saving a record waits for the same lock", async () => {
    await otherWriter();
    await getLocalFileStorage().upsert("learnings", { id: "l5", title: "Mine" });
    expect(readLocal("learnings.json").map((r) => r.id)).toEqual(["l1", "l2", "l3", "l4", "l5"]);
  });
});
