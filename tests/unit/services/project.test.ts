/**
 * GIT-144: one order decides the project everywhere, and session_start says so
 * when nothing named one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { configuredProject, repoProject, resolveProject } from "../../../src/services/project.js";
import { resolveThreadScope } from "../../../src/services/thread-scope.js";
import { sessionStart } from "../../../src/tools/session-start.js";
import { createLearning } from "../../../src/tools/create-learning.js";
import { clearGitmemDirCache } from "../../../src/services/gitmem-dir.js";
import { clearCurrentSession } from "../../../src/services/session-state.js";
import { resetTier } from "../../../src/services/tier.js";
import { resetLocalFileStorage } from "../../../src/services/local-file-storage.js";

const ROOT = path.resolve(__dirname, "../../..");
let tmp: string;
let home: string;
let store: string;
let repo: string;

const writeConfig = (dir: string, config: unknown) => {
  fs.mkdirSync(path.join(dir, ".gitmem"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitmem", "config.json"), typeof config === "string" ? config : JSON.stringify(config));
};
const mkdir = (...parts: string[]) => {
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-project-")));
  home = mkdir(tmp, "home");
  store = mkdir(home, ".gitmem");
  repo = mkdir(home, "code", "api");
  mkdir(repo, ".git");
  vi.stubEnv("GITMEM_TIER", "free");
  vi.stubEnv("GITMEM_DIR", store);
  vi.stubEnv("GITMEM_PROJECT", "");
  vi.spyOn(process, "cwd").mockReturnValue(repo);
  resetTier();
  resetLocalFileStorage();
  clearGitmemDirCache();
  clearCurrentSession();
});
afterEach(() => {
  clearCurrentSession();
  clearGitmemDirCache();
  vi.unstubAllEnvs();
  resetTier();
  resetLocalFileStorage();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("the order", () => {
  it("argument, session, GITMEM_PROJECT, repo config, store config, default", async () => {
    expect(configuredProject()).toEqual({ project: "default", source: "none" });
    writeConfig(home, { project: "from-store" });
    expect(configuredProject()).toEqual({ project: "from-store", source: "store" });
    writeConfig(repo, { project: "from-repo" });
    expect(configuredProject()).toEqual({ project: "from-repo", source: "repo" });
    vi.stubEnv("GITMEM_PROJECT", " from-env ");
    expect(configuredProject()).toEqual({ project: "from-env", source: "env" });
    expect(resolveProject()).toBe("from-env");
    expect(resolveThreadScope().project).toBe("from-env");

    await sessionStart({ project: "from-session" });
    expect(resolveProject()).toBe("from-session");
    expect(resolveThreadScope().project).toBe("from-session");
    expect(resolveProject("from-argument")).toBe("from-argument");
  });

  it("a session's project does not outlive it", async () => {
    await sessionStart({ project: "one" });
    clearCurrentSession();
    fs.rmSync(path.join(store, "sessions"), { recursive: true });
    fs.rmSync(path.join(store, "active-sessions.json"));
    expect(resolveProject()).toBe("default");
  });
});

describe("the repo's config", () => {
  it("is found from a subfolder, past a config that names nothing", () => {
    writeConfig(repo, { project: "api" });
    const sub = mkdir(repo, "packages", "web");
    writeConfig(sub, {});
    expect(repoProject(sub, home)).toBe("api");
    writeConfig(sub, "not json");
    expect(repoProject(sub, home)).toBe("api");
    writeConfig(sub, { project: "web" });
    expect(repoProject(sub, home)).toBe("web");
  });

  it("is not looked for above the repository root, a worktree's .git file included", () => {
    writeConfig(path.join(home, "code"), { project: "outer" });
    expect(repoProject(repo, home)).toBeNull();
    const worktree = mkdir(home, "code", "tree");
    expect(repoProject(worktree, home)).toBe("outer");
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere");
    expect(repoProject(worktree, home)).toBeNull();
  });

  it("stops at home, whose .gitmem is the store", () => {
    writeConfig(home, { project: "store" });
    expect(repoProject(mkdir(home, "loose"), home)).toBeNull();
    expect(repoProject(home, home)).toBeNull();
  });
});

describe("tools with no session open", () => {
  it("create_learning saves to the project session_start would have used", async () => {
    vi.stubEnv("GITMEM_PROJECT", "agent-work");
    const saved = await createLearning({
      learning_type: "pattern", title: "Sub-agents inherit the environment", description: "One setting covers them all.",
    });
    expect(saved.success).toBe(true);
    const rows = JSON.parse(fs.readFileSync(path.join(store, "learnings.json"), "utf-8"));
    expect(rows.map((r: { project: string }) => r.project)).toEqual(["agent-work"]);
  });
});

describe("session_start", () => {
  const notice = /No project named.*init --project <name>.*GITMEM_PROJECT/;

  it("says in one line when nothing names a project, on a new session only", async () => {
    const first = await sessionStart({});
    expect(first.project).toBe("default");
    expect(first.display!.split("\n").filter((l) => notice.test(l))).toHaveLength(1);
    const resumed = await sessionStart({});
    expect(resumed.resumed).toBe(true);
    expect(resumed.display).not.toMatch(notice);
  });

  it.each([
    ["the argument, even for default itself", () => {}, { project: "default" }, "default"],
    ["GITMEM_PROJECT", () => vi.stubEnv("GITMEM_PROJECT", "env-name"), {}, "env-name"],
    ["the repo", () => writeConfig(repo, { project: "repo-name" }), {}, "repo-name"],
    ["the store", () => writeConfig(home, { project: "store-name" }), {}, "store-name"],
  ])("says nothing when the project comes from %s", async (_name, arrange, params, expected) => {
    arrange();
    const result = await sessionStart(params);
    expect(result.project).toBe(expected);
    expect(result.display).not.toMatch(notice);
  });

  it("GITMEM_PROJECT resumes a session of its own project only", async () => {
    const other = await sessionStart({ project: "other" });
    vi.stubEnv("GITMEM_PROJECT", "mine");
    const mine = await sessionStart({});
    expect(mine.session_id).not.toBe(other.session_id);
    expect(mine.project).toBe("mine");
    const again = await sessionStart({});
    expect(again.session_id).toBe(mine.session_id);
    expect(again.display).not.toContain("no project was passed");
  });
});

describe("init", () => {
  const init = (args: string[] = [], env: Record<string, string> = {}, cwd = repo) => {
    const run = spawnSync(process.execPath, [path.join(ROOT, "bin", "init-wizard.js"), "--yes", "--client", "claude", ...args], {
      cwd, encoding: "utf-8", env: { PATH: process.env.PATH!, HOME: home, USERPROFILE: home, NO_COLOR: "1", ...env },
    });
    expect(run.status, run.stderr).toBe(0);
    return run.stdout;
  };
  const named = (dir = repo) => JSON.parse(fs.readFileSync(path.join(dir, ".gitmem", "config.json"), "utf-8")).project;
  const save = (file: string, rows: unknown[]) => fs.writeFileSync(path.join(store, file), JSON.stringify(rows));

  it("names a new repo after its folder, says so, and keeps that name", () => {
    const spaced = mkdir(home, "code", "My  App (v2)");
    expect(init(["--starters"], {}, spaced)).toContain('Named this project "My-App-v2"');
    expect(named(spaced)).toBe("My-App-v2");
    expect(init([], {}, spaced)).toContain("Project: My-App-v2");
    // The first repo's records are not in "default", so the second is named too.
    save("learnings.json", [{ id: "1", project: "My-App-v2" }]);
    init();
    expect(named()).toBe("api");
  });

  it.each(["learnings.json", "decisions.json", "sessions.json"])("leaves a repo unnamed while default holds records in %s", (file) => {
    save(file, [{ id: "1", title: "mine" }]);
    expect(init()).toContain("init --project <name>");
    expect(named()).toBeUndefined();
    init(["--project", "chosen"]);
    expect(named()).toBe("chosen");
  });

  it("takes the name this folder's sessions already use", () => {
    save("sessions.json", [
      // Windows reports one folder as both C: and c:.
      { id: "1", project: "acme", cwd: process.platform === "win32" ? repo.toUpperCase() : repo },
      { id: "2", project: "other", cwd: "/somewhere/else" },
    ]);
    expect(init()).toContain('Named this project "acme"');
    expect(named()).toBe("acme");
  });

  it("does not guess for a Pro store, which it cannot look into", () => {
    writeConfig(home, { api_key: "x" });
    expect(init()).toContain("No project name set");
    expect(named()).toBeUndefined();
  });

  it("knows a Pro store by its secret files too", () => {
    expect(init([], { SUPABASE_URL_FILE: path.join(home, "url") })).toContain("No project name set");
    expect(named()).toBeUndefined();
  });

  it("writes no name of its own when GITMEM_PROJECT gives one, or in a dry run", () => {
    expect(init([], { GITMEM_PROJECT: "env-name" })).toContain("Project: env-name");
    expect(named()).toBeUndefined();
    expect(init(["--dry-run"])).toContain('Would name this project "api"');
    expect(named()).toBeUndefined();
  });
});
