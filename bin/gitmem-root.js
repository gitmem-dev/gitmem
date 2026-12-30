/**
 * GIT-115: where the CLI puts things, split the same way the server reads them.
 *
 * The store (learnings, threads, sessions, decisions, the closing payload and
 * its template) belongs in the root the server reads. That is resolved exactly
 * as src/services/gitmem-dir.ts does, without a running session: GITMEM_DIR,
 * then GITMEM_HOME/.gitmem, then ~/.gitmem. `init` used to seed <cwd>/.gitmem,
 * which the server has not read since GIT-91, so a fresh install saw no
 * starter lessons and was told its store was "NOT being read".
 *
 * The repo keeps its own .gitmem/ for two things only: config.json with the
 * project name (the SessionStart hook reads it from the repo) and the hook
 * scripts (committed settings refer to them by relative path).
 */

import { existsSync, readFileSync, realpathSync } from "fs";
import { basename, dirname, join, sep } from "path";
import { homedir } from "os";

/** The root the server reads. */
export function storeRoot() {
  if (process.env.GITMEM_DIR) return process.env.GITMEM_DIR;
  return join(process.env.GITMEM_HOME || homedir(), ".gitmem");
}

/** The repo's .gitmem/: config.json and hooks/ only. */
export function repoGitmemDir(cwd = process.cwd()) {
  return join(cwd, ".gitmem");
}

/** A path shortened to ~ for display. */
export function displayPath(p) {
  const home = homedir();
  return p === home || p.startsWith(home + sep) ? "~" + p.slice(home.length) : p;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

function isHome(dir) {
  try {
    return realpathSync(dir) === realpathSync(homedir());
  } catch {
    return dir === homedir();
  }
}

/**
 * GIT-144: the project already named for this folder, by GITMEM_PROJECT, the
 * repo or the store. Same order as src/services/project.ts.
 */
export function namedProject(cwd = process.cwd()) {
  const env = process.env.GITMEM_PROJECT?.trim();
  if (env) return env;
  for (let dir = cwd; !isHome(dir); dir = dirname(dir)) {
    const name = readJson(join(dir, ".gitmem", "config.json"))?.project;
    if (typeof name === "string" && name.trim()) return name.trim();
    if (dirname(dir) === dir || existsSync(join(dir, ".git"))) break;
  }
  return readJson(join(storeRoot(), "config.json"))?.project || null;
}

/** Windows reports one folder as both C: and c:. */
function sameFolder(a, b) {
  return process.platform === "win32" ? String(a).toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * GIT-144: a project name for a repo that has none, or null when that could
 * hide records already saved under "default". The name its sessions already
 * use, passed with each call or set in the client's config, and otherwise that
 * of its folder.
 *
 * Threads are not looked at: on the free tier they show in every project. A
 * Pro store cannot be asked from here, so it always counts as holding records.
 */
export function suggestProjectName(cwd, starterIds) {
  const store = storeRoot();
  const config = readJson(join(store, "config.json")) || {};
  const proVariables = ["SUPABASE_URL", "SUPABASE_URL_FILE", "GITMEM_API_KEY", "GITMEM_API_KEY_FILE"];
  if (proVariables.some((name) => process.env[name]) || config.supabase_url || config.api_key) return null;
  if (isHome(cwd) || dirname(cwd) === cwd) return null;
  for (const file of ["learnings.json", "decisions.json", "sessions.json"]) {
    const path = join(store, file);
    if (!existsSync(path)) continue;
    const records = readJson(path);
    if (!Array.isArray(records)) return null;
    if (records.some((r) => (r?.project || "default") === "default" && !starterIds.has(r?.id))) return null;
  }
  const sessions = readJson(join(store, "sessions.json"));
  const used = Array.isArray(sessions) ? sessions.findLast((s) => sameFolder(s?.cwd, cwd) && s.project)?.project : null;
  if (used) return used;
  return basename(cwd).replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|-+$/g, "") || null;
}
