/**
 * GIT-137: a standard close by the generated instructions takes one call.
 *
 * Fresh `init` in an empty repo with a clean HOME, then the session_close call
 * exactly as the generated CLAUDE.md shows it. Also: the file route still works,
 * and re-running `init` replaces instructions an older version wrote.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, realpathSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { createMcpClient, callTool, getToolResultText, isToolError, type McpTestClient } from "./mcp-client.js";

const ROOT = join(__dirname, "../..");
const GITMEM_BIN = join(ROOT, "bin/gitmem.js");
const UUID = /[0-9a-f]{8}-[0-9a-f-]{27}/;

let home: string;
let repo: string;
let mcp: McpTestClient | null = null;

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(GITMEM_|SUPABASE_|OPENAI_|OPENROUTER_)/.test(k)) env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, GITMEM_DIR: "", GITMEM_HOME: "", NO_COLOR: "1", GITMEM_TIER: "free", SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" };
}

function init(...args: string[]): string {
  const r = spawnSync(process.execPath, [GITMEM_BIN, "init", "--yes", "--project", "acme", ...args], { cwd: repo, env: cleanEnv(), encoding: "utf-8", timeout: 60_000 });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  return r.stdout + r.stderr;
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await callTool(mcp!.client, name, args);
  const text = getToolResultText(result);
  expect(isToolError(result), text).toBe(false);
  return text;
}

async function start(): Promise<{ id: string; text: string }> {
  const text = await call("session_start", { agent_identity: "cli", force: true, project: "acme" });
  return { id: UUID.exec(text)![0], text };
}

const storedSession = (id: string) =>
  JSON.parse(readFileSync(join(home, ".gitmem", "sessions.json"), "utf-8")).find((s: { id: string }) => s.id === id);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "gitmem-git137-home-")));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "gitmem-git137-repo-")));
});

afterEach(async () => {
  await mcp?.cleanup();
  mcp = null;
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("GIT-137: standard close from the generated instructions", () => {
  it.each([
    ["claude", "CLAUDE.md"],
    ["cursor", ".cursorrules"],
    ["windsurf", ".windsurfrules"],
    ["vscode", ".github/copilot-instructions.md"],
  ])("%s: one session_close call, taken from %s, closes the session", async (client, file) => {
    init("--client", client);
    const instructions = readFileSync(join(repo, file), "utf-8");
    const example = JSON.parse([...instructions.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes("closing_reflection"))!);

    mcp = await createMcpClient(cleanEnv(), { cwd: repo });
    const { id } = await start();
    const out = await call("session_close", { ...example, session_id: id });

    expect(out).toContain("COMPLETE");
    expect(out).not.toMatch(/closing-payload|not found|Missing|requires/);
    expect(storedSession(id).closing_reflection).toMatchObject(example.closing_reflection);
  }, 90_000);

  it("the per-session file session_start names still closes the session, and is removed", async () => {
    init("--client", "claude");
    mcp = await createMcpClient(cleanEnv(), { cwd: repo });
    const { id, text } = await start();
    const file = /close payload file \(optional\): (\S+)/.exec(text)![1];
    expect(file).toBe(join(home, ".gitmem", "sessions", id, "closing-payload.json"));

    writeFileSync(file, JSON.stringify({ closing_reflection: { what_broke: "from the file", what_worked: "y", scars_applied: [] }, human_corrections: "none" }));
    expect(await call("session_close", { session_id: id, close_type: "standard" })).toContain("COMPLETE");
    expect(storedSession(id).closing_reflection.what_broke).toBe("from the file");
    expect(existsSync(file)).toBe(false);
  }, 60_000);

  it("a root payload is removed once used, so it cannot refuse the next session's close", async () => {
    init("--client", "claude");
    mcp = await createMcpClient(cleanEnv(), { cwd: repo });
    const rootFile = join(home, ".gitmem", "closing-payload.json");
    const reflection = { what_broke: "a", what_took_longer: "b", do_differently: "c", what_worked: "d", wrong_assumption: "e", scars_applied: [] };

    const first = await start();
    writeFileSync(rootFile, JSON.stringify({ session_id: first.id, closing_reflection: reflection, human_corrections: "none" }));
    expect(await call("session_close", { session_id: first.id, close_type: "standard" })).toContain("COMPLETE");
    expect(existsSync(rootFile)).toBe(false);

    // One left behind by 1.12.0, which did not remove it.
    writeFileSync(rootFile, JSON.stringify({ session_id: first.id, closing_reflection: reflection }));
    const second = await start();
    expect(await call("session_close", { session_id: second.id, close_type: "standard", closing_reflection: { ...reflection, what_broke: "second" }, human_corrections: "none" })).toContain("COMPLETE");
    expect(storedSession(second.id).closing_reflection.what_broke).toBe("second");
  }, 60_000);
});

describe("GIT-137: re-running init updates the instructions", () => {
  it.each([
    ["claude", "CLAUDE.md", "<!-- gitmem:start -->", "<!-- gitmem:end -->"],
    ["cursor", ".cursorrules", "# --- gitmem:start ---", "# --- gitmem:end ---"],
    ["windsurf", ".windsurfrules", "# --- gitmem:start ---", "# --- gitmem:end ---"],
    ["vscode", ".github/copilot-instructions.md", "<!-- gitmem:start -->", "<!-- gitmem:end -->"],
  ])("%s: replaces the old section and nothing else", (client, file, startMarker, endMarker) => {
    const path = join(repo, file);
    mkdirSync(dirname(path), { recursive: true });
    const before = "# My project\n\nMy rules.\n\n";
    const after = "\n\n## Below\n\nMore of my rules.\n";
    const old = `${before}${startMarker}\nwrite them straight to \`.gitmem/closing-payload.json\`\n${endMarker}${after}`;
    writeFileSync(path, old);

    init("--client", client, "--dry-run");
    expect(readFileSync(path, "utf-8")).toBe(old);

    expect(init("--client", client)).toContain(`Updated the gitmem section in ${file}`);
    const updated = readFileSync(path, "utf-8");
    expect(updated.startsWith(before + startMarker)).toBe(true);
    expect(updated.endsWith(endMarker + after)).toBe(true);
    expect(updated).toContain("Call `session_close` once");
    expect(updated).not.toContain("closing-payload");

    expect(init("--client", client)).toContain("Instructions already up to date");
    expect(readFileSync(path, "utf-8")).toBe(updated);
  }, 60_000);

  it("leaves a section with no end marker alone, and says so", () => {
    const broken = "<!-- gitmem:start -->\nmy text runs on\n";
    writeFileSync(join(repo, "CLAUDE.md"), broken);
    expect(init("--client", "claude")).toContain("was not updated");
    expect(readFileSync(join(repo, "CLAUDE.md"), "utf-8")).toBe(broken);
  }, 60_000);
});
