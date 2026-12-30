/**
 * GIT-133: setup.sql must work on a Supabase project that grants nothing by
 * default, which is every project created since 2026-05-30.
 *
 * The real server runs against a local PostgREST (local-supabase.ts).
 */

import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { callTool, createMcpClient, getToolResultText, isToolError, type McpTestClient } from "./mcp-client.js";
import { startLocalSupabase, type LocalSupabase } from "./local-supabase.js";

const SETUP_SQL = readFileSync(join(__dirname, "../../schema/setup.sql"), "utf-8");
// A setup.sql from before the grants.
const SETUP_SQL_V180 = readFileSync(join(__dirname, "../fixtures/schema/setup-v1.8.0.sql"), "utf-8");
/** What `activate` applies: the file without the licence section. */
const CUSTOMER_SQL = SETUP_SQL.slice(0, SETUP_SQL.indexOf("-- License Management Tables"));

let dockerAvailable = false;
try {
  // The first call on a fresh CI runner has to wait for Docker to start.
  execFileSync("docker", ["info"], { timeout: 60_000, stdio: "ignore" });
  dockerAvailable = true;
} catch (error) {
  // Skipping is for developer machines. In CI a skip would look like a pass.
  if (process.env.CI) throw error;
}

let client: McpTestClient | undefined;
let home = "";

async function startServer(store: LocalSupabase, key = store.serviceKey): Promise<McpTestClient> {
  home = mkdtempSync(join(tmpdir(), "gitmem-133-"));
  client = await createMcpClient({
    HOME: home, USERPROFILE: home,
    GITMEM_HOME: "",
    GITMEM_DIR: join(home, ".gitmem"),
    GITMEM_TIER: "pro",
    GITMEM_API_KEY: "",
    GITMEM_TABLE_PREFIX: "",
    GITMEM_SEARCH_MODE: "local",
    SUPABASE_URL: store.url,
    SUPABASE_SERVICE_ROLE_KEY: key,
    SUPABASE_KEY: "",
    DATABASE_URL: "",
    OPENAI_API_KEY: "",
    OPENROUTER_API_KEY: "",
    GITMEM_EMBEDDING_PROVIDER: "ollama",
    OLLAMA_URL: store.embeddingsUrl,
    GITMEM_OLLAMA_MODEL: "fake",
    GITMEM_EMBEDDING_DIM: "1536",
    GITMEM_PROJECT: "grants",
  });
  return client;
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await callTool(client!.client, name, args);
  return { text: getToolResultText(result), error: isToolError(result) };
};

/** The write path is checked in the background after startup, so wait for its answer. */
async function checkedHealth() {
  let health = await call("health");
  for (let i = 0; i < 50 && health.text.includes("not checked yet"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    health = await call("health");
  }
  return health;
}

afterEach(async () => {
  await client?.cleanup();
  client = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

describe.skipIf(!dockerAvailable)("GIT-133: a Supabase project without automatic grants", () => {
  let store: LocalSupabase;
  beforeAll(async () => {
    store = await startLocalSupabase({ autoGrants: false });
    await store.applySql(SETUP_SQL_V180); // here, not in a test: it cannot be applied twice
  }, 180_000);
  afterAll(async () => {
    await store?.stop();
  });

  it("says what is missing when the tables have no grants", async () => {
    await startServer(store);
    await call("session_start", { project: "grants" });
    const health = await checkedHealth();
    expect(health.text).toMatch(/no permission/i);
    expect(health.text).toContain("npx gitmem-mcp setup");
  });

  it("names a wrong key instead of blaming the setup when the key is not the service_role key", async () => {
    await startServer(store, store.anonKey);
    await call("session_start", { project: "grants" });
    const health = await checkedHealth();
    expect(health.text).toMatch(/not the service_role key/i);
  });

  it("a whole session reaches the store once the current setup.sql is applied, with no request refused", async () => {
    await store.applySql(CUSTOMER_SQL);
    await store.applySql(CUSTOMER_SQL); // re-applicable
    store.requests.length = 0;

    await startServer(store);
    const start = await call("session_start", { project: "grants" });
    const sessionId = start.text.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0];
    expect(sessionId).toBeTruthy();
    await call("create_learning", {
      learning_type: "scar",
      title: "Grants are not automatic on new Supabase projects",
      description: "Tables created without a GRANT cannot be read through the Data API.",
      severity: "high",
      counter_arguments: ["The old default granted them.", "The dashboard shows the table anyway."],
      project: "grants",
    });
    await call("recall", { plan: "create tables on a new Supabase project with grants", project: "grants" });
    await call("create_decision", { title: "Grant explicitly", decision: "setup.sql grants", rationale: "New projects do not.", project: "grants" });
    await call("create_thread", { text: "Check the grants on a real new project" });
    const close = await call("session_close", {
      session_id: sessionId,
      close_type: "standard",
      closing_reflection: {
        what_broke: "none", what_took_longer: "none", do_differently: "none", what_worked: "grants",
        wrong_assumption: "none", scars_applied: [], institutional_memory_items: "none",
        collaborative_dynamic: "none", rapport_notes: "none",
      },
      human_corrections: "none",
    });
    expect(close.text).toContain("COMPLETE");
    const health = await checkedHealth();
    expect(health.text).toMatch(/writes are durable/);

    const refused = store.requests.filter((r) => r.status === 401 || r.status === 403);
    expect(refused).toEqual([]);
    for (const table of ["gitmem_learnings", "gitmem_decisions", "gitmem_threads", "gitmem_sessions"]) {
      const { rows } = await store.pg.query(`SELECT count(*)::int AS n FROM ${table}`);
      expect(rows[0].n, table).toBeGreaterThan(0);
    }
  });

  it("the service role can use every object setup.sql creates, and the anon role gets no table", async () => {
    await store.applySql(SETUP_SQL); // whole file, licence section included
    const { rows } = await store.pg.query(`
      SELECT c.relname AS name,
             has_table_privilege('service_role', c.oid, 'SELECT') AS can_read,
             c.relkind = 'v' OR has_table_privilege('service_role', c.oid, 'INSERT')
               AND has_table_privilege('service_role', c.oid, 'UPDATE')
               AND has_table_privilege('service_role', c.oid, 'DELETE') AS can_write,
             has_table_privilege('anon', c.oid, 'SELECT') AS anon_reads
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v') ORDER BY 1`);
    expect(rows.length).toBe(14);
    expect(rows.filter((r) => !r.can_read || !r.can_write)).toEqual([]);
    expect(rows.filter((r) => r.anon_reads)).toEqual([]);
  });
});

describe.skipIf(!dockerAvailable)("GIT-133: an existing project keeps its data and its grants", () => {
  it("re-applying the current setup.sql over v1.8.0 changes no row and no existing grant", async () => {
    const store = await startLocalSupabase({ autoGrants: true });
    try {
      await store.applySql(SETUP_SQL_V180);
      await store.pg.query(`INSERT INTO gitmem_learnings (id, learning_type, title, description, project)
        VALUES (gen_random_uuid(), 'win', 'kept', 'kept', 'grants')`);
      const snapshot = async () => ({
        rows: (await store.pg.query("SELECT * FROM gitmem_learnings ORDER BY id")).rows,
        grants: (await store.pg.query(`SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
          WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'service_role') ORDER BY 1, 2, 3`)).rows,
      });
      const before = await snapshot();
      await store.applySql(SETUP_SQL);
      const after = await snapshot();
      expect(after.rows).toEqual(before.rows);
      expect(after.grants).toEqual(expect.arrayContaining(before.grants));
    } finally {
      await store.stop();
    }
  }, 180_000);
});
