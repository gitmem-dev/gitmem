/**
 * GIT-147: retire a scar or decision, bring it back, and read decisions.
 *
 * The real server runs against each store a user can have: the free tier's
 * local files, a Pro store set up with v1.8.0's setup.sql, and one set up with
 * today's. Assertions on what was saved read the store itself.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { callTool, createMcpClient, getToolResultText, type McpTestClient } from "./mcp-client.js";
import { startLocalSupabase, type LocalSupabase } from "./local-supabase.js";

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

type Row = Record<string, unknown> & { id: string };
type Table = "learnings" | "decisions" | "knowledge_triples";

const PROJECT = "retire";
const MISSING_ID = "00000000-0000-4000-8000-000000000000";
const short = (id: string) => id.slice(0, 8);

const STORES = [
  { name: "free", sql: null, autoGrants: false },
  { name: "Pro, v1.8.0 database", sql: V180_SQL, autoGrants: true },
  { name: "Pro, current database", sql: TODAY_SQL, autoGrants: false },
];

for (const target of STORES) {
  describe.skipIf(target.sql !== null && !dockerAvailable)(`GIT-147 on ${target.name}`, () => {
    let store: LocalSupabase | undefined;
    let client: McpTestClient | undefined;
    const homes: string[] = [];
    let home = "";

    /** A server with empty caches. On free the memory is in the home folder, so that one is kept. */
    async function freshServer(extra: Record<string, string> = {}): Promise<void> {
      await client?.cleanup();
      if (!home || store) {
        home = mkdtempSync(join(tmpdir(), "gitmem-147-"));
        homes.push(home);
      }
      client = await createMcpClient({
        HOME: home, USERPROFILE: home,
        GITMEM_HOME: "",
        GITMEM_DIR: join(home, ".gitmem"),
        GITMEM_TIER: store ? "pro" : "free",
        GITMEM_API_KEY: "",
        GITMEM_TABLE_PREFIX: "",
        GITMEM_SEARCH_MODE: "local",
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
        GITMEM_PROJECT: PROJECT,
        ...extra,
      });
      await call("session_start", { project: PROJECT });
      if (store) await call("gitmem-cache-flush");
    }

    const call = async (name: string, args: Record<string, unknown> = {}) =>
      getToolResultText(await callTool(client!.client, name, args));

    /** What is actually stored, not what a tool said. */
    async function rows(table: Table): Promise<Row[]> {
      if (!store) {
        const file = join(home, ".gitmem", `${table}.json`);
        return existsSync(file) ? JSON.parse(readFileSync(file, "utf-8")) : [];
      }
      const name = table === "knowledge_triples" ? table : `gitmem_${table}`;
      const response = await fetch(`${store.url}/rest/v1/${name}?select=*`, {
        headers: { apikey: store.serviceKey, Authorization: `Bearer ${store.serviceKey}` },
      });
      expect(response.status).toBe(200);
      return response.json() as Promise<Row[]>;
    }
    const row = async (table: Table, id: string) => (await rows(table)).find((r) => r.id === id)!;
    const linksFor = async (id: string) =>
      (await rows("knowledge_triples")).filter((r) => r.source_type === "lifecycle" && r.object === id);

    async function backdate(id: string, day: string): Promise<void> {
      const change = { decision_date: day, created_at: `${day}T12:00:00.000Z` };
      if (!store) {
        const file = join(home, ".gitmem", "decisions.json");
        const all = JSON.parse(readFileSync(file, "utf-8")) as Row[];
        writeFileSync(file, JSON.stringify(all.map((r) => (r.id === id ? { ...r, ...change } : r))));
        return;
      }
      const response = await fetch(`${store.url}/rest/v1/gitmem_decisions?id=eq.${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", apikey: store.serviceKey, Authorization: `Bearer ${store.serviceKey}` },
        body: JSON.stringify(change),
      });
      expect(response.ok).toBe(true);
    }

    async function learning(title: string, extra: Record<string, unknown> = {}): Promise<string> {
      const text = await call("create_learning", {
        learning_type: "scar",
        title,
        description: title,
        severity: "high",
        counter_arguments: ["You might think it is fine.", "You might think it is rare."],
        project: PROJECT,
        ...extra,
      });
      const id = text.match(/ID: ([0-9a-f-]{36})/)?.[1];
      expect(id, text).toBeTruthy();
      return id!;
    }

    async function decision(title: string, extra: Record<string, unknown> = {}): Promise<string> {
      const text = await call("create_decision", {
        title,
        decision: `${title}: the ruling`,
        rationale: "because of the evidence",
        project: PROJECT,
        ...extra,
      });
      const id = text.match(/ID: ([0-9a-f-]{36})/)?.[1];
      expect(id, text).toBeTruthy();
      return id!;
    }

    // A low threshold, so "not recalled" never means "scored too low".
    const recalls = async (id: string, plan: string, extra: Record<string, unknown> = {}) =>
      (await call("recall", { plan, project: PROJECT, match_count: 10, similarity_threshold: 0.05, ...extra })).includes(`id:${short(id)}`);

    beforeAll(async () => {
      if (target.sql) {
        store = await startLocalSupabase({ autoGrants: target.autoGrants });
        await store.applySql(target.sql);
      }
      await freshServer();
    }, 240_000);

    afterAll(async () => {
      await client?.cleanup();
      await store?.stop();
      for (const dir of homes) rmSync(dir, { recursive: true, force: true });
    });

    it("a replaced scar leaves recall, stays in search with its replacement, and can be reopened", async () => {
      const old = await learning("walrus queue drops jobs");
      const next = await learning("walrus queue drops jobs only when full");
      expect(await recalls(old, "walrus queue drops jobs")).toBe(true);

      await call("retire_record", { id: short(old), replaced_by: short(next) });

      expect((await row("learnings", old)).is_active).toBe(false);
      expect((await row("learnings", next)).is_active).not.toBe(false);
      expect(await linksFor(old)).toMatchObject([
        { subject: next, predicate: "supersedes", object: old, project: PROJECT },
      ]);
      expect(await recalls(old, "walrus queue drops jobs")).toBe(false);
      expect(await recalls(next, "walrus queue drops jobs")).toBe(true);

      const found = await call("search", { query: "walrus queue drops jobs", project: PROJECT });
      expect(found).toContain(`id:${short(old)}`);
      expect(found).toContain(`replaced by ${short(next)}`);

      await call("reopen_record", { id: old });

      expect((await row("learnings", old)).is_active).toBe(true);
      expect(await linksFor(old)).toEqual([]);
      expect(await recalls(old, "walrus queue drops jobs")).toBe(true);
      expect(await call("search", { query: "walrus queue drops jobs", project: PROJECT })).not.toContain("replaced by");
      // The retirement is kept as history, not deleted.
      expect(
        (await rows("knowledge_triples")).filter((r) => r.object === old && r.source_type === "lifecycle_reopened")
      ).toHaveLength(1);
    });

    it("resolving needs evidence, and stores it", async () => {
      const id = await learning("ferret parser rejects commas");

      expect(await call("retire_record", { id })).toMatch(/evidence/i);
      expect(await call("retire_record", { id, evidence: "   " })).toMatch(/evidence/i);
      expect((await row("learnings", id)).is_active).not.toBe(false);
      expect(await linksFor(id)).toEqual([]);

      await call("retire_record", { id, evidence: "fixed in commit abc1234" });

      expect((await row("learnings", id)).is_active).toBe(false);
      const [link] = await linksFor(id);
      expect(link.subject).toContain("fixed in commit abc1234");
      expect(await recalls(id, "ferret parser rejects commas")).toBe(false);
      expect(await call("search", { query: "ferret parser rejects commas", project: PROJECT })).toContain(
        "fixed in commit abc1234"
      );
    });

    it("a new scar can replace old ones as it is created", async () => {
      const a = await learning("otter retry storms");
      const b = await learning("otter retry floods");
      const next = await learning("otter retries need jitter", { supersedes: [a, short(b)] });

      for (const id of [a, b]) {
        expect((await row("learnings", id)).is_active).toBe(false);
        expect((await linksFor(id))[0].subject).toBe(next);
      }
    });

    it("a replaced decision leaves session start, and is marked in the list, by ID and in search", async () => {
      const old = await decision("zebra pricing is monthly");
      const next = await decision("zebra pricing is yearly", { supersedes: [old] });
      expect(await linksFor(old)).toMatchObject([{ subject: next, predicate: "supersedes" }]);

      await freshServer();
      const start = await call("session_start", { project: PROJECT, force: true });
      expect(start).toContain("zebra pricing is yearly");
      expect(start).not.toContain("zebra pricing is monthly");

      const list = await call("list_decisions", { project: PROJECT });
      expect(list).toContain(`id:${short(next)}`);
      expect(list).not.toContain(`id:${short(old)}`);
      const all = await call("list_decisions", { project: PROJECT, include_retired: true });
      expect(all).toContain(`id:${short(old)}`);
      expect(all).toContain(`replaced by ${short(next)}`);

      const opened = await call("list_decisions", { id: short(old) });
      expect(opened).toContain("zebra pricing is monthly: the ruling");
      expect(opened).toContain("because of the evidence");
      expect(opened).toContain(`replaced by ${short(next)}`);

      const found = await call("search", { query: "what did we decide about the price of zebras? pricing", project: PROJECT });
      expect(found).toContain(`id:${short(next)}`);
      expect(found).toContain(`id:${short(old)}`);
      expect(found).toContain(`replaced by ${short(next)}`);

      await call("reopen_record", { id: old });
      expect(await call("list_decisions", { project: PROJECT })).toContain(`id:${short(old)}`);
    });

    it("refuses what would leave the records contradicting each other, and saves nothing", async () => {
      const a = await learning("heron cache one");
      const b = await learning("heron cache two");
      const c = await learning("heron cache three");
      const elsewhere = await learning("heron cache elsewhere", { project: "another-project" });
      await call("retire_record", { id: a, replaced_by: b });
      await call("retire_record", { id: b, replaced_by: c });
      const linksBefore = (await rows("knowledge_triples")).filter((r) => r.source_type === "lifecycle").length;
      expect(linksBefore).toBeGreaterThanOrEqual(2);
      const activeBefore = (await rows("learnings")).filter((r) => r.is_active !== false).length;

      expect(await call("retire_record", { id: c, replaced_by: a })).toMatch(/circular/i);
      expect(await call("retire_record", { id: c, replaced_by: c })).toMatch(/itself/i);
      expect(await call("retire_record", { id: c, replaced_by: elsewhere })).toMatch(/project/i);
      expect(await call("retire_record", { id: a, replaced_by: c })).toMatch(/already/i);
      expect(await call("retire_record", { id: c, replaced_by: MISSING_ID })).toMatch(/no .*found/i);
      expect(await call("reopen_record", { id: c })).toMatch(/not retired/i);

      expect((await rows("knowledge_triples")).filter((r) => r.source_type === "lifecycle")).toHaveLength(linksBefore);
      expect((await rows("learnings")).filter((r) => r.is_active !== false)).toHaveLength(activeBefore);
    });

    it("creates nothing when a record it should replace cannot be retired", async () => {
      const decisions = (await rows("decisions")).length;
      const learnings = (await rows("learnings")).length;
      const text = await call("create_decision", {
        title: "ghost replacement", decision: "d", rationale: "r", project: PROJECT, supersedes: [MISSING_ID],
      });
      expect(text).toMatch(/nothing was saved/i);
      const other = await call("create_learning", {
        learning_type: "pattern", title: "ghost replacement", description: "d", project: PROJECT, supersedes: [MISSING_ID],
      });
      expect(other).toMatch(/nothing was saved/i);
      expect(await rows("decisions")).toHaveLength(decisions);
      expect(await rows("learnings")).toHaveLength(learnings);
    });

    it("lists decisions by date, text and page, beyond the last five days", async () => {
      const ids: string[] = [];
      for (const n of [1, 2, 3]) {
        const id = await decision(`gecko ruling ${["alpha", "bravo", "charlie"][n - 1]}`);
        await backdate(id, `2025-03-0${n}`);
        ids.push(id);
      }
      const window = { project: PROJECT, since: "2025-03-01", until: "2025-03-03" };
      const all = await call("list_decisions", window);
      for (const id of ids) expect(all).toContain(`id:${short(id)}`);

      const later = await call("list_decisions", { ...window, since: "2025-03-02" });
      expect(later).not.toContain(`id:${short(ids[0])}`);
      expect(later).toContain(`id:${short(ids[1])}`);

      const text = await call("list_decisions", { project: PROJECT, query: "gecko bravo" });
      expect(text).toContain(`id:${short(ids[1])}`);
      expect(text).not.toContain(`id:${short(ids[2])}`);

      const page = await call("list_decisions", { ...window, limit: 2, offset: 2 });
      expect(page).toContain(`id:${short(ids[0])}`); // newest first
      expect(page).not.toContain(`id:${short(ids[2])}`);

      expect(await call("list_decisions", { ...window, project: "another-project" })).not.toContain(`id:${short(ids[0])}`);
    });

    it("retires several in one call, all or none, and undoes them together", async () => {
      const keep = await learning("puffin lease expires during deploys");
      const dups = [await learning("puffin lease expires in deploys"), await learning("puffin lease expires while deploying")];

      expect(await call("retire_record", { ids: [dups[0], MISSING_ID], replaced_by: keep })).toMatch(/nothing stored/i);
      expect((await row("learnings", dups[0])).is_active).toBe(true);

      const text = await call("retire_record", { ids: dups.map(short), replaced_by: short(keep) });
      const batch = text.match(/batch: "([0-9a-f]{8})"/)?.[1];
      expect(batch, text).toBeTruthy();
      for (const id of dups) {
        expect((await row("learnings", id)).is_active).toBe(false);
        expect((await linksFor(id))[0].subject).toBe(keep);
        expect(await recalls(id, "puffin lease expires")).toBe(false);
      }

      expect(await call("reopen_record", { batch })).toContain("Reopened 2 records");
      for (const id of dups) {
        expect((await row("learnings", id)).is_active).toBe(true);
        expect(await linksFor(id)).toEqual([]);
        expect(await recalls(id, "puffin lease expires")).toBe(true);
      }
    });

    it("an amended decision stays, with the change beside it wherever it is shown", async () => {
      const old = await decision("lemur billing starts in January");
      const change = "Starts in March, not January";
      const next = await decision("lemur billing start moves", { amends: [{ id: short(old), what_changed: change }] });
      const note = new RegExp(`${short(next)}: ${change}`);

      await freshServer();
      expect(await call("session_start", { project: PROJECT, force: true })).toMatch(note);
      const list = await call("list_decisions", { project: PROJECT });
      expect(list).toContain(`id:${short(old)}`);
      expect(list).toMatch(note);
      expect(await call("list_decisions", { id: old })).toContain(`${change} (${short(next)})`);
      expect(await call("search", { query: "lemur billing january", project: PROJECT })).toMatch(note);

      // The change ends when the decision that made it is retired.
      await call("retire_record", { id: next, evidence: "back to January" });
      expect(await call("list_decisions", { id: old })).not.toContain(change);
      await call("reopen_record", { id: next });
      expect(await call("list_decisions", { id: old })).toContain(change);

      const before = (await rows("decisions")).length;
      const scar = await learning("lemur scar");
      for (const id of [scar, MISSING_ID]) {
        expect(await call("create_decision", {
          title: "t", decision: "d", rationale: "r", project: PROJECT, amends: [{ id, what_changed: "x" }],
        })).toMatch(/nothing was saved/i);
      }
      expect(await rows("decisions")).toHaveLength(before);
    });

    it("suggests duplicates, changes nothing, and the call it gives works", async () => {
      const project = "compact";
      const make = (title: string, extra = {}) => learning(title, { project, ...extra });
      const strong = await make("Narwhal exporter times out on large tables", { severity: "critical" });
      const weak = await make("Narwhal exporter times out on very large tables", { severity: "low" });
      const other = await make("Rotate the signing key every quarter");
      const one = await decision("Quokka reports ship weekly", { project });
      const two = await decision("Quokka reports ship weekly now", { project });
      await freshServer();
      const before = JSON.stringify([await rows("learnings"), await rows("decisions"), await rows("knowledge_triples")]);

      const text = await call("compaction_suggestions", { project });

      expect(text).toContain("2 suggestions");
      expect(text).toContain(`keep  ${short(strong)}`);
      expect(text).not.toContain(short(other));
      expect(text).toContain(short(one));
      expect(text).toContain(short(two));
      expect(JSON.stringify([await rows("learnings"), await rows("decisions"), await rows("knowledge_triples")])).toBe(before);
      expect(await call("compaction_suggestions", { project, kind: "decisions" })).toContain("1 suggestion ");
      expect(await call("compaction_suggestions", { project: "somewhere-else" })).toContain("Nothing to suggest");

      const [, id, by] = text.match(/retire_record\(id: "([0-9a-f]{8})", replaced_by: "([0-9a-f]{8})"\)/)!;
      expect([id, by]).toEqual([short(weak), short(strong)]);
      await call("retire_record", { id, replaced_by: by });
      expect(await call("compaction_suggestions", { project, kind: "learnings" })).toContain("Nothing to suggest");
    });

    it.skipIf(target.sql === null)("suggests scars that agents dismissed as out of date, in the agents' words", async () => {
      const project = "said";
      const fixed = await learning("Pangolin importer loses the last row", { project });
      const elsewhere = await learning("Ibex's `tunnel` needs a $TOKEN", { project });
      const answers = [
        { id: fixed, plan: "change the pangolin importer", reason: "Already fixed in commit abc1234, which flushes the buffer before closing" },
        { id: elsewhere, plan: "open the ibex tunnel", reason: "This is about a different project, there is no tunnel in this one" },
      ];
      await freshServer();
      const start = await call("session_start", { project, force: true });
      const session = start.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/)![0];
      for (const { id, plan, reason } of answers) {
        // One result: every scar shown has to be answered, or nothing is recorded.
        expect(await call("recall", { plan, project, match_count: 1, similarity_threshold: 0.05 })).toContain(`id:${short(id)}`);
        expect(await call("confirm_scars", { confirmations: [{ scar_id: id, decision: "N_A", evidence: reason }] })).toContain("ACCEPTED");
      }
      const none = "none";
      expect(await call("session_close", {
        session_id: session, close_type: "standard", human_corrections: none,
        closing_reflection: {
          what_broke: none, what_took_longer: none, do_differently: none, what_worked: none, wrong_assumption: none,
          scars_applied: [], institutional_memory_items: none, collaborative_dynamic: none, rapport_notes: none,
        },
      })).toContain("COMPLETE");
      await expect.poll(async () => call("compaction_suggestions", { project }), { timeout: 15_000 }).toContain("2 suggestions");
      const text = await call("compaction_suggestions", { project });
      for (const { reason } of answers) expect(text).toContain(reason);
      expect(text).toContain("fixed or no longer true");
      expect(text).toContain(`retire_record(id: "${short(fixed)}", evidence:`);
      expect(text).toContain("did not apply 1x");
      // Still true somewhere, so it is moved, not retired. No title in the command: shells quote differently.
      expect(text).toContain(`migrate-project --from "said" --to <that project> --match "${elsewhere}" --dry-run`);
      expect((await row("learnings", fixed)).is_active).toBe(true);
    });

    it("pages through the log", async () => {
      const project = "pages";
      const ids: string[] = [];
      for (const n of ["one", "two", "three"]) ids.unshift(await learning(`toucan ${n}`, { project }));
      const first = await call("log", { project, limit: 2 });
      expect(first).toContain(`id:${short(ids[0])}`);
      expect(first).not.toContain(`id:${short(ids[2])}`);
      expect(first).toContain("More: offset 2");
      const second = await call("log", { project, limit: 2, offset: 2 });
      expect(second).toContain(`id:${short(ids[2])}`);
      expect(second).not.toContain(`id:${short(ids[1])}`);
      expect(second).not.toContain("More:");
    });

    it.skipIf(target.sql === null)("a retired scar also leaves recall when the store does the searching", async () => {
      await freshServer({ GITMEM_SEARCH_MODE: "remote" });
      const id = await learning("stork lease expires early");
      expect(await recalls(id, "stork lease expires early")).toBe(true); // and cached
      await call("retire_record", { id, evidence: "lease removed" });
      expect(await recalls(id, "stork lease expires early")).toBe(false);
      await call("reopen_record", { id });
      expect(await recalls(id, "stork lease expires early")).toBe(true);
    });

    it("recall leaves out wins when asked, by call or by setting", async () => {
      const win = await learning("badger deploys green", { learning_type: "win" });
      const scar = await learning("badger deploys need a lock");
      expect(await recalls(win, "badger deploys")).toBe(true);
      expect(await recalls(win, "badger deploys", { include_wins: false })).toBe(false);
      expect(await recalls(scar, "badger deploys", { include_wins: false })).toBe(true);

      await freshServer({ GITMEM_RECALL_WINS: "false" });
      expect(await recalls(win, "badger deploys")).toBe(false);
      expect(await recalls(scar, "badger deploys")).toBe(true);
      expect(await recalls(win, "badger deploys", { include_wins: true })).toBe(true);
      expect(await call("search", { query: "badger deploys", project: PROJECT })).toContain(`id:${short(win)}`);
    });
  });
}
