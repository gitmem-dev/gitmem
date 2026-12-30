/**
 * GIT-138: existing installs get the fixed hooks.
 *
 * The hook scripts in a repo are copies, so upgrading the package changed
 * nothing there, and a second `init` said "already configured". The behaviour
 * of the scripts themselves is covered by hooks/tests/test-hooks.sh; this
 * covers how they get installed, updated and removed.
 *
 * Clean HOME, clean repo, the real CLI. No Supabase, no Docker: safe for CI.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync, utimesSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const GITMEM_BIN = join(__dirname, "../../bin/gitmem.js");
const SCRIPTS = join(__dirname, "../../hooks/scripts");
const FOREIGN = { SessionEnd: [{ hooks: [{ type: "command", command: "echo mine" }] }] };

let home: string;
let repo: string;
let legacy: string;

function run(cmd: string, args: string[], input = "") {
  const r = spawnSync(cmd, args, {
    cwd: repo, input, encoding: "utf-8", timeout: 60_000,
    env: { PATH: process.env.PATH!, HOME: home, USERPROFILE: home, NO_COLOR: "1", GITMEM_TIER: "free", GITMEM_ENABLED: "1", GITMEM_LEGACY_STATE_PARENT: legacy },
  });
  return r.stdout + r.stderr;
}
const gitmem = (...args: string[]) => run("node", [GITMEM_BIN, ...args]);
const settingsPath = () => join(repo, ".claude", "settings.json");
const settings = () => JSON.parse(readFileSync(settingsPath(), "utf-8"));
const endCommands = () => (settings().hooks?.SessionEnd ?? []).flatMap((g: any) => g.hooks.map((h: any) => h.command));

/** What 1.12.0 left in a repo: no SessionEnd entry, no helper, older scripts. */
function makeOld() {
  const s = settings();
  s.hooks.SessionEnd = FOREIGN.SessionEnd;
  writeFileSync(settingsPath(), JSON.stringify(s, null, 2));
  rmSync(join(repo, ".gitmem/hooks/hook-state.sh"));
  rmSync(join(repo, ".gitmem/hooks/session-end.sh"));
  writeFileSync(join(repo, ".gitmem/hooks/recall-check.sh"), "#!/bin/bash\n# old\n");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gitmem-git138-home-"));
  repo = mkdtempSync(join(tmpdir(), "gitmem-git138-repo-"));
  legacy = join(home, "legacy-tmp");
  mkdirSync(legacy);
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describe("GIT-138: hook state clean-up reaches installs", () => {
  it.each([["init", ["init", "--yes", "--client", "claude"]], ["install-hooks", ["install-hooks", "--client", "claude"]]])(
    "%s registers SessionEnd, and the installed hooks leave no folder behind", (_name, args) => {
      mkdirSync(join(repo, ".claude"));
      gitmem(...args);
      expect(endCommands()).toEqual(["bash .gitmem/hooks/session-end.sh"]);

      const input = JSON.stringify({ session_id: "abc-123" });
      const start = settings().hooks.SessionStart[0].hooks[0].command;
      expect(run("bash", ["-c", start], input)).toContain("SESSION START");
      expect(readdirSync(join(home, ".gitmem/hook-state"))).toEqual(["abc-123"]);
      run("bash", ["-c", endCommands()[0]], input);
      expect(readdirSync(join(home, ".gitmem/hook-state"))).toEqual([]);
      expect(readdirSync(legacy)).toEqual([]);
    }, 60_000);

  it("a second init updates old scripts and adds SessionEnd, keeping everyone else's hooks", () => {
    gitmem("init", "--yes", "--client", "claude");
    makeOld();
    const before = settings().hooks;

    expect(gitmem("init", "--yes", "--client", "claude")).toContain("Updated gitmem's hooks");
    for (const f of readdirSync(SCRIPTS)) {
      expect(readFileSync(join(repo, ".gitmem/hooks", f), "utf-8"), f).toBe(readFileSync(join(SCRIPTS, f), "utf-8"));
    }
    expect(endCommands()).toEqual(["echo mine", "bash .gitmem/hooks/session-end.sh"]);
    const { SessionEnd: _a, ...restBefore } = before;
    const { SessionEnd: _b, ...restAfter } = settings().hooks;
    expect(restAfter).toEqual(restBefore);
    expect(readdirSync(join(repo, ".claude")).some((f) => f.startsWith("settings.json.gitmem-backup-"))).toBe(true);

    // Nothing left to do the third time.
    const text = readFileSync(settingsPath(), "utf-8");
    expect(gitmem("init", "--yes", "--client", "claude")).toContain("hooks already configured");
    expect(readFileSync(settingsPath(), "utf-8")).toBe(text);
  }, 90_000);

  it("--dry-run changes nothing", () => {
    gitmem("init", "--yes", "--client", "claude");
    makeOld();
    const text = readFileSync(settingsPath(), "utf-8");
    gitmem("init", "--yes", "--dry-run", "--client", "claude");
    expect(readFileSync(settingsPath(), "utf-8")).toBe(text);
    expect(existsSync(join(repo, ".gitmem/hooks/session-end.sh"))).toBe(false);
  }, 60_000);

  it("a second init updates Cursor's scripts and leaves its hooks file alone", () => {
    gitmem("init", "--yes", "--client", "cursor");
    const file = join(repo, ".cursor/hooks.json");
    const text = readFileSync(file, "utf-8");
    rmSync(join(repo, ".gitmem/hooks/hook-state.sh"));
    gitmem("init", "--yes", "--client", "cursor");
    expect(existsSync(join(repo, ".gitmem/hooks/hook-state.sh"))).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe(text);
  }, 60_000);

  it("uninstall-hooks takes SessionEnd out, keeps the other hook, and spares state still in use", () => {
    gitmem("init", "--yes", "--client", "claude");
    makeOld();
    gitmem("init", "--yes", "--client", "claude");
    // Shared by every repo: a session open in another one keeps its folder.
    const twoDaysAgo = Date.now() / 1000 - 2 * 86_400;
    for (const d of [join(home, ".gitmem/hook-state/live"), join(home, ".gitmem/hook-state/stale"), join(legacy, "gitmem-hooks-live"), join(legacy, "gitmem-hooks-stale"), join(legacy, "other-stale")]) {
      mkdirSync(d, { recursive: true });
      if (d.endsWith("stale")) utimesSync(d, twoDaysAgo, twoDaysAgo);
    }
    gitmem("uninstall-hooks", "--client", "claude");
    expect(endCommands()).toEqual(["echo mine"]);
    expect(readdirSync(join(home, ".gitmem/hook-state"))).toEqual(["live"]);
    expect(readdirSync(legacy).sort()).toEqual(["gitmem-hooks-live", "other-stale"]);
  }, 90_000);
});
