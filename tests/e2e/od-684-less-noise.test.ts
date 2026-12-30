/**
 * OD-684: less noise for new users, through the real CLI and the built server.
 *
 * - init adds no starter scars unless asked (--starters)
 * - recall returns nothing when nothing fits
 * - starters can be left out of recall and search
 * - confirm_scars says what happened to confirmations it could not use
 * - GITMEM_QUIET drops the echo instructions and the decoration
 *
 * Clean HOME, clean repo. No Supabase, no Docker: safe for CI.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile as execFileCb } from "child_process";
import { promisify } from "util";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, realpathSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createMcpClient, callTool, listTools, getToolResultText, type McpTestClient } from "./mcp-client.js";

const execFile = promisify(execFileCb);
const GITMEM_BIN = join(__dirname, "../../bin/gitmem.js");
const STARTERS: Array<{ id: string }> = JSON.parse(readFileSync(join(__dirname, "../../schema/starter-scars.json"), "utf-8"));

let home: string;
let repo: string;
let mcp: McpTestClient | undefined;

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(GITMEM_|SUPABASE_|OPENAI_|OPENROUTER_|NO_COLOR)/.test(k)) env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, GITMEM_DIR: "", GITMEM_HOME: "", GITMEM_TIER: "free", SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "", ...extra };
}
const init = async (...args: string[]) =>
  (await execFile("node", [GITMEM_BIN, "init", "--yes", "--client", "claude", ...args], { cwd: repo, env: cleanEnv(), timeout: 60_000 })).stdout;
const learningsFile = () => join(home, ".gitmem", "learnings.json");
const learnings = (): Array<{ id: string; title: string }> => JSON.parse(readFileSync(learningsFile(), "utf-8"));
async function start(extra: Record<string, string> = {}) {
  if (mcp) await mcp.cleanup();
  mcp = await createMcpClient(cleanEnv(extra), { cwd: repo });
  return getToolResultText(await callTool(mcp.client, "session_start", { agent_identity: "cli", force: true }));
}
const call = async (tool: string, args: Record<string, unknown>) => getToolResultText(await callTool(mcp!.client, tool, args));
/** Ids shown in a recall or search result; not its wording, which repeats titles. */
const shownIds = (text: string) => [...text.matchAll(/id:([0-9a-f-]{8})/g)].map((m) => m[1]);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "gitmem-od684-home-")));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "gitmem-od684-repo-")));
});
afterEach(async () => {
  if (mcp) await mcp.cleanup();
  mcp = undefined;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("OD-684: init", () => {
  it("adds no starter scars, and says how to get them", async () => {
    const out = await init();
    expect(learnings()).toEqual([]);
    expect(out).toContain("--starters");
  });

  it("--starters adds them once, also to a store that already holds more of your own", async () => {
    await init();
    const own = Array.from({ length: STARTERS.length + 1 }, (_, i) => ({ id: `own-${i}`, title: `Own ${i}` }));
    writeFileSync(learningsFile(), JSON.stringify(own));
    await init("--starters");
    expect(learnings()).toHaveLength(own.length + STARTERS.length);
    await init("--starters");
    expect(learnings()).toHaveLength(own.length + STARTERS.length);
  });

  it("run again without --starters leaves an existing store as it is", async () => {
    await init("--starters");
    const before = readFileSync(learningsFile(), "utf-8");
    await init();
    expect(readFileSync(learningsFile(), "utf-8")).toBe(before);
  });

  it("--dry-run --starters writes nothing", async () => {
    const out = await init("--dry-run", "--starters");
    expect(out).toContain(`${STARTERS.length} starter`);
    expect(() => learnings()).toThrow();
  });
});

describe("OD-684: recall and search", () => {
  it("an empty store says so and how to fill it", async () => {
    await init();
    await start();
    const text = await call("recall", { plan: "run a database migration" });
    expect(shownIds(text)).toEqual([]);
    expect(text).toContain("No lessons saved yet");
  });

  it("returns nothing for a plan that shares only common words", async () => {
    await init("--starters");
    await start();
    expect(shownIds(await call("recall", { plan: "evaluate whether gitmem is useful" }))).toEqual([]);
    expect(shownIds(await call("recall", { plan: "add a dark mode toggle" }))).toEqual([]);
    expect(shownIds(await call("recall", { plan: "run a database migration" })).length).toBeGreaterThan(0);
  });

  it("starters can be left out per call, or for recall by setting", async () => {
    await init("--starters");
    await start();
    const plan = "run a database migration";
    expect(shownIds(await call("recall", { plan, include_starters: false }))).toEqual([]);
    expect(shownIds(await call("search", { query: plan })).length).toBeGreaterThan(0);
    expect(shownIds(await call("search", { query: plan, include_starters: false }))).toEqual([]);

    await start({ GITMEM_RECALL_STARTERS: "false" });
    expect(shownIds(await call("recall", { plan }))).toEqual([]);
    expect(shownIds(await call("recall", { plan, include_starters: true })).length).toBeGreaterThan(0);
    expect(shownIds(await call("search", { query: plan })).length).toBeGreaterThan(0);
  });
});

describe("OD-684: confirm_scars with nothing waiting", () => {
  it("says the confirmations were not recorded, and that nothing is blocked", async () => {
    await init("--starters");
    await start();
    const confirmations = STARTERS.slice(0, 3).map((s) => ({
      scar_id: s.id, decision: "N_A", evidence: "This plan does not touch what that lesson is about, so it does not apply here.",
    }));
    const text = await call("confirm_scars", { confirmations });
    expect(text).toContain("3 confirmations were not recorded");
    expect(text).toContain("Nothing is blocked");
  });
});

describe("GITMEM_QUIET", () => {
  it("drops the echo instructions and decoration, and keeps the content", async () => {
    await init("--starters");
    const plan = "run a database migration";
    const loudStart = await start();
    const loud = await call("recall", { plan });
    const loudHelp = await call("gitmem-help", {});
    const loudTools = JSON.stringify(await listTools(mcp!.client));
    for (const t of [loudStart, loud, loudHelp]) expect(t).toContain("DISPLAY PROTOCOL");
    expect(loudTools).toContain("DISPLAY:");

    const quietStart = await start({ GITMEM_QUIET: "1" });
    const quiet = await call("recall", { plan });
    const quietHelp = await call("gitmem-help", {});
    for (const t of [quietStart, quiet, quietHelp]) {
      expect(t).not.toContain("DISPLAY PROTOCOL");
      expect(t).not.toMatch(/───|●|⬢|\u001b\[/);
    }
    expect(JSON.stringify(await listTools(mcp!.client))).not.toContain("DISPLAY:");
    expect(shownIds(quiet)).toEqual(shownIds(loud));
    expect(quietStart).toContain("gitmem");
  });

  it("holds for the very first session, whose welcome also asks for an echo", async () => {
    await init();
    const text = await start({ GITMEM_QUIET: "1" });
    expect(text).toContain("Welcome to gitmem");
    expect(text).not.toMatch(/verbatim/i);
  });

  it("GITMEM_QUIET=0 and =false leave the output as it was", async () => {
    await init();
    expect(await start({ GITMEM_QUIET: "0" })).toContain("DISPLAY PROTOCOL");
    expect(await start({ GITMEM_QUIET: "false" })).toContain("DISPLAY PROTOCOL");
  });
});
