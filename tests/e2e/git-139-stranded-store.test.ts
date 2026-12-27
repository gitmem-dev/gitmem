/**
 * GIT-139: the "Memory store found but NOT being read" notice has an end.
 *
 * It showed at every session_start for weeks, including after the user had run
 * the command it named: migrate-root copies and leaves the source alone, so the
 * source still counted as a live, unread store.
 *
 * Clean HOME, clean repo, the real CLI and the built server. No Supabase.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, realpathSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createMcpClient, callTool, getToolResultText, isToolError } from "./mcp-client.js";

const GITMEM_BIN = join(__dirname, "../../bin/gitmem.js");
const NOTICE = "NOT being read";

let home: string;
let repo: string;
const store = () => join(repo, ".gitmem");

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(GITMEM_|SUPABASE_|OPENAI_|OPENROUTER_)/.test(k)) env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, GITMEM_DIR: "", GITMEM_HOME: "", NO_COLOR: "1", GITMEM_TIER: "free", SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" };
}

function migrateRoot(...args: string[]) {
  const r = spawnSync(process.execPath, [GITMEM_BIN, "migrate-root", ...args], { cwd: repo, env: cleanEnv(), encoding: "utf-8", timeout: 60_000 });
  return { code: r.status, out: r.stdout + r.stderr };
}

/** A new server process per call, as a new chat would have. */
async function startSession(): Promise<string> {
  const mcp = await createMcpClient(cleanEnv(), { cwd: repo });
  try {
    const result = await callTool(mcp.client, "session_start", { agent_identity: "cli", force: true, project: "acme" });
    const text = getToolResultText(result);
    if (isToolError(result)) throw new Error(text);
    return text;
  } finally {
    await mcp.cleanup();
  }
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "gitmem-git139-home-")));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "gitmem-git139-repo-")));
  mkdirSync(join(repo, ".gitmem", "hooks"), { recursive: true });
  mkdirSync(join(home, ".gitmem"), { recursive: true });
  writeFileSync(join(store(), "learnings.json"), JSON.stringify([
    { id: "11111111-1111-4111-8111-111111111111", title: "old one" },
    { id: "22222222-2222-4222-8222-222222222222", title: "old two" },
  ]));
  writeFileSync(join(home, ".gitmem", "learnings.json"), JSON.stringify([
    { id: "33333333-3333-4333-8333-333333333333", title: "already here" },
  ]));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("GIT-139: the stranded-store notice ends", () => {
  it("an untouched store is reported with counts, both ways out, and the active store's path", async () => {
    for (const text of [await startSession(), await startSession()]) {
      expect(text).toContain(NOTICE);
      expect(text).toContain("2 learnings");
      expect(text).toContain("migrate-root --dismiss");
      expect(text).not.toContain("1.8.0");
      expect(text).toContain(`store: ${join(home, ".gitmem")}`);
    }
  }, 90_000);

  it("a clean migrate-root ends it, and the records are in the store being read", async () => {
    expect(await startSession()).toContain(NOTICE);

    const preview = migrateRoot("--dry-run");
    expect(preview.code, preview.out).toBe(0);
    expect(await startSession()).toContain(NOTICE); // a preview settles nothing

    const run = migrateRoot();
    expect(run.code, run.out).toBe(0);

    const after = await startSession();
    expect(after).not.toContain(NOTICE);
    expect(after).toContain(`store: ${join(home, ".gitmem")}`); // the path shows without a notice too
    const titles = JSON.parse(readFileSync(join(home, ".gitmem", "learnings.json"), "utf-8")).map((l: { title: string }) => l.title);
    expect(titles.sort()).toEqual(["already here", "old one", "old two"]);
  }, 120_000);

  it("--dismiss ends it and copies nothing", async () => {
    const before = readFileSync(join(home, ".gitmem", "learnings.json"), "utf-8");

    const run = migrateRoot("--dismiss");
    expect(run.code, run.out).toBe(0);

    expect(await startSession()).not.toContain(NOTICE);
    expect(readFileSync(join(home, ".gitmem", "learnings.json"), "utf-8")).toBe(before);
    expect(existsSync(join(store(), "learnings.json"))).toBe(true);
  }, 60_000);

  it("a partial migration keeps the notice", async () => {
    writeFileSync(join(home, ".gitmem", "decisions.json"), "[]");
    writeFileSync(join(store(), "decisions.json"), "{ not json");

    const run = migrateRoot();
    expect(run.code).toBe(1);
    expect(run.out).toContain("NOT merged");

    expect(await startSession()).toContain(NOTICE);
  }, 60_000);

  it("refuses a misspelt option before it copies anything", () => {
    const before = readFileSync(join(home, ".gitmem", "learnings.json"), "utf-8");
    for (const args of [["--dismis"], ["--from"], ["--dismiss", "--dry-run"]]) {
      const run = migrateRoot(...args);
      expect(run.code, args.join(" ")).toBe(1);
      expect(run.out).toContain("Usage:");
    }
    expect(readFileSync(join(home, ".gitmem", "learnings.json"), "utf-8")).toBe(before);
    expect(existsSync(join(store(), "ignore-stranded.json"))).toBe(false);
  });
});
