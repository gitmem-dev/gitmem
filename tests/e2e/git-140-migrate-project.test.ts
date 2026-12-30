/**
 * GIT-140 and GIT-144: name the project once, and move what landed in "default".
 *
 * The real server and the real command run against each store a user can have:
 * the free tier's local files, a Pro store set up with v1.8.0's setup.sql, and
 * one set up with today's. The server stays up during a move, as it does for a
 * user. Assertions on what was saved read the store itself.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { callTool, createMcpClient, getToolResultText, type McpTestClient } from "./mcp-client.js";
import { startLocalSupabase, type LocalSupabase } from "./local-supabase.js";

const GITMEM_BIN = join(__dirname, "../../bin/gitmem.js");
const customerPart = (sql: string) => sql.slice(0, sql.indexOf("-- License Management Tables"));
const TODAY_SQL = customerPart(readFileSync(join(__dirname, "../../schema/setup.sql"), "utf-8"));
const V180_SQL = customerPart(readFileSync(join(__dirname, "../fixtures/schema/setup-v1.8.0.sql"), "utf-8"));

let dockerAvailable = false;
try {
  execFileSync("docker", ["info"], { timeout: 60_000, stdio: "ignore" });
  dockerAvailable = true;
} catch (error) {
  // Skipping is for developer machines. In CI a skip would look like a pass.
  if (process.env.CI) throw error;
}

type Row = Record<string, unknown> & { id: string; project?: string | null };
type Table = "learnings" | "decisions" | "sessions" | "threads" | "knowledge_triples";
const TABLES: Table[] = ["learnings", "decisions", "sessions", "threads", "knowledge_triples"];

const short = (id: string) => id.slice(0, 8);

const STORES = [
  { name: "free", sql: null, autoGrants: false },
  { name: "Pro, v1.8.0 database", sql: V180_SQL, autoGrants: true },
  { name: "Pro, current database", sql: TODAY_SQL, autoGrants: false },
];

for (const target of STORES) {
  describe.skipIf(target.sql !== null && !dockerAvailable)(`GIT-140 on ${target.name}`, () => {
    let store: LocalSupabase | undefined;
    let client: McpTestClient | undefined;
    let home = "";
    let repo = "";

    const env = (extra: Record<string, string> = {}): Record<string, string> => ({
      HOME: home, USERPROFILE: home,
      GITMEM_HOME: "",
      GITMEM_DIR: join(home, ".gitmem"),
      GITMEM_CACHE_DIR: join(home, "result-cache"),
      GITMEM_TIER: store ? "pro" : "free",
      GITMEM_API_KEY: "",
      GITMEM_TABLE_PREFIX: "",
      GITMEM_SEARCH_MODE: "local",
      GITMEM_PROJECT: "",
      SUPABASE_URL: store?.url ?? "",
      SUPABASE_SERVICE_ROLE_KEY: store?.serviceKey ?? "",
      SUPABASE_KEY: "",
      DATABASE_URL: "",
      OPENAI_API_KEY: "",
      OPENROUTER_API_KEY: "",
      GITMEM_EMBEDDING_PROVIDER: store ? "ollama" : "",
      OLLAMA_URL: store?.embeddingsUrl ?? "",
      GITMEM_OLLAMA_MODEL: "fake",
      GITMEM_EMBEDDING_DIM: "1536",
      ...extra,
    });

    async function startServer(extra: Record<string, string> = {}): Promise<string> {
      await client?.cleanup();
      client = await createMcpClient(env(extra), { cwd: repo });
      return call("session_start", { force: true });
    }

    const call = async (name: string, args: Record<string, unknown> = {}) =>
      getToolResultText(await callTool(client!.client, name, args));

    /**
     * `npx gitmem-mcp migrate-project ...`, beside the running server. On Pro the
     * store's gateway lives in this process, so the call must not block it.
     */
    function migrate(...args: string[]): Promise<{ code: number; out: string }> {
      return new Promise((resolve) => {
        execFile(
          process.execPath,
          [GITMEM_BIN, "migrate-project", ...args],
          { cwd: repo, env: { ...process.env, ...env(), NO_COLOR: "1" }, timeout: 60_000 },
          (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, out: stdout + stderr }),
        );
      });
    }
    const undoFile = (out: string) => out.match(/Undo file: (.*)/)![1];

    /** What is actually stored, not what a tool said. Embeddings included. */
    async function rows(table: Table): Promise<Row[]> {
      if (!store) {
        const file = join(home, ".gitmem", `${table}.json`);
        return existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : [];
      }
      const name = table === "knowledge_triples" ? table : `gitmem_${table}`;
      return (await store.pg.query(`SELECT t.*, t.id::text AS id FROM ${name} t ORDER BY t.id`)).rows;
    }
    const row = async (table: Table, id: string) => (await rows(table)).find((r) => r.id === id)!;
    /** Threads have no project on the free tier. */
    const withProject = TABLES.filter((t) => target.sql !== null || t !== "threads");
    async function countIn(project: string): Promise<Record<string, number>> {
      const counts: Record<string, number> = {};
      for (const table of withProject) {
        counts[table] = (await rows(table)).filter((r) => (r.project ?? "default") === project).length;
      }
      return counts;
    }
    /** Links, metrics and session rows are written after the tool has answered. */
    async function settled(): Promise<void> {
      let last = "";
      for (let i = 0; i < 20; i++) {
        const now = JSON.stringify(await countIn("default"));
        if (now === last && i > 2) return;
        last = now;
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    async function learning(title: string, extra: Record<string, unknown> = {}): Promise<string> {
      const text = await call("create_learning", {
        learning_type: "scar",
        title,
        description: title,
        severity: "high",
        counter_arguments: ["You might think it is fine.", "You might think it is rare."],
        ...extra,
      });
      const id = text.match(/ID: ([0-9a-f-]{36})/)?.[1];
      expect(id, text).toBeTruthy();
      return id!;
    }

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), "gitmem-140-"));
      repo = join(home, "code", "api");
      mkdirSync(repo, { recursive: true });
      if (target.sql) {
        store = await startLocalSupabase({ autoGrants: target.autoGrants });
        await store.applySql(target.sql);
      }
    }, 240_000);

    afterAll(async () => {
      await client?.cleanup();
      await store?.stop();
      rmSync(home, { recursive: true, force: true });
    });

    it("GITMEM_PROJECT decides where records go, with no project on any call", async () => {
      const start = await startServer({ GITMEM_PROJECT: "from-env" });
      expect(start).toContain("· from-env");
      expect(start).not.toContain("No project named");
      expect((await row("learnings", await learning("badger config is inherited"))).project).toBe("from-env");
    });

    it("moves everything out of default while a server runs, and takes it back", async () => {
      expect(await startServer()).toContain("No project named");
      const old = await learning("walrus queue drops jobs");
      const next = await learning("walrus queue drops jobs only when full", { supersedes: [old] });
      await call("create_decision", { title: "zebra pricing is yearly", decision: "yearly", rationale: "simpler" });
      const thread = (await call("create_thread", { text: "Find out why the walrus queue fills up" })).match(/t-[0-9a-f]{8}/)![0];
      if (store) {
        // More rows than one page of the command reads.
        await store.pg.query(
          `INSERT INTO gitmem_learnings (learning_type, title, description, project)
           SELECT 'pattern', 'bulk ' || n, 'bulk', CASE WHEN n % 2 = 0 THEN 'default' END FROM generate_series(1, 1200) n`,
        );
      }
      await settled();
      const inDefault = await countIn("default");
      const elsewhere = await countIn("from-env");
      const embeddings = async () => (await rows("learnings")).map((r) => [r.id, r.embedding ?? null]);
      const embeddingsBefore = await embeddings();

      const dry = await migrate("--from", "default", "--to", "api", "--dry-run");
      expect(dry.code, dry.out).toBe(0);
      expect(dry.out).toMatch(new RegExp(` ${inDefault.learnings} {2}learnings`));
      expect(await countIn("default")).toEqual(inDefault);

      const unconfirmed = await migrate("--from", "default", "--to", "api");
      expect(unconfirmed.code).toBe(1);
      expect(unconfirmed.out).toContain("--yes");
      expect(await countIn("default")).toEqual(inDefault);

      const real = await migrate("--from", "default", "--to", "api", "--yes");
      expect(real.code, real.out).toBe(0);
      expect(real.out).toMatch(new RegExp(` ${inDefault.learnings} {2}learnings moved`));
      expect(await countIn("api")).toEqual(inDefault);
      expect(Object.values(await countIn("default")).every((n) => n === 0)).toBe(true);
      expect(await countIn("from-env")).toEqual(elsewhere);
      expect(await embeddings()).toEqual(embeddingsBefore);

      // The server that was running all along.
      expect(await call("list_threads", { project: "api" })).toContain(thread);
      expect(await call("list_decisions", { project: "api" })).toContain("zebra pricing is yearly");
      expect(await call("list_decisions", { project: "default" })).not.toContain("zebra pricing is yearly");
      const plan = { project: "api", match_count: 10 };
      const recalled = await call("recall", { plan: "walrus queue drops jobs", similarity_threshold: 0.05, ...plan });
      expect(recalled).toContain(`id:${short(next)}`);
      expect(recalled).not.toContain(`id:${short(old)}`);
      expect(await call("search", { query: "walrus queue drops jobs", ...plan })).toContain(`replaced by ${short(next)}`);

      const undone = await migrate("--undo", undoFile(real.out), "--yes");
      expect(undone.code, undone.out).toBe(0);
      expect(await countIn("default")).toEqual(inDefault);
      if (store) {
        // Rows that had no project have none again.
        const { rows: untagged } = await store.pg.query("SELECT count(*)::int AS n FROM gitmem_learnings WHERE project IS NULL");
        expect(untagged[0].n).toBe(600);
      }

      // Moved again, the thread can be resolved from a session in its new project.
      expect((await migrate("--from", "default", "--to", "api", "--yes")).code).toBe(0);
      await call("session_start", { project: "api" });
      const resolved = await call("resolve_thread", { thread_id: thread, resolution_note: "It fills when the disk is slow" });
      expect(resolved).toMatch(/resolved/i);
      expect(resolved).not.toContain("not permitted");
    }, 120_000);

    it("--match can part two linked records, and the link still reads", async () => {
      await startServer({ GITMEM_PROJECT: "mixed" });
      const old = await learning("otter retry storms");
      const next = await learning("ferret backoff has jitter", { supersedes: [old] });
      await settled();

      const moved = await migrate("--from", "mixed", "--to", "otters", "--match", "OTTER RETRY", "--yes");
      expect(moved.code, moved.out).toBe(0);
      expect((await row("learnings", old)).project).toBe("otters");
      expect((await row("learnings", next)).project).toBe("mixed");
      const link = (await rows("knowledge_triples")).find((r) => r.source_type === "lifecycle" && r.object === old)!;
      expect(link.project).toBe("otters");

      expect(await call("search", { query: "otter retry storms" })).toContain(`replaced by ${short(next)}`);
      await call("reopen_record", { id: old });
      expect((await row("learnings", old)).is_active).toBe(true);
    });
  });
}
