/**
 * GIT-144: which project a call belongs to. The only place that decides it.
 *
 * Order: the `project` argument, the project of the session being served,
 * GITMEM_PROJECT, the repo's .gitmem/config.json, the store's config.json,
 * then "default".
 *
 * Nothing is cached: several sessions on different projects can be open at
 * once, so an answer worked out for one of them must not outlive its call.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { getConfigProject, sameDirectory } from "./gitmem-dir.js";
import { getProject } from "./session-state.js";
import type { Project } from "../types/index.js";

export const DEFAULT_PROJECT = "default";

export interface ConfiguredProject {
  project: Project;
  /** What named it. "none" means nothing did, and the project is "default". */
  source: "env" | "repo" | "store" | "none";
}

/** GITMEM_PROJECT, or null when unset or blank. */
export function envProject(): Project | null {
  return process.env.GITMEM_PROJECT?.trim() || null;
}

/**
 * The project in the nearest .gitmem/config.json that names one, looking from
 * `cwd` up to the repository root. The home directory is not looked at: its
 * .gitmem is the store, which is asked separately.
 */
export function repoProject(cwd: string = process.cwd(), home: string = os.homedir()): Project | null {
  let dir = path.resolve(cwd);
  for (;;) {
    if (sameDirectory(dir, home)) return null;
    try {
      const { project } = JSON.parse(fs.readFileSync(path.join(dir, ".gitmem", "config.json"), "utf-8"));
      if (typeof project === "string" && project.trim()) return project.trim();
    } catch {
      // No config here, or not readable as one: keep looking.
    }
    const parent = path.dirname(dir);
    // .git is a file in a worktree or submodule.
    if (parent === dir || fs.existsSync(path.join(dir, ".git"))) return null;
    dir = parent;
  }
}

/** The project the environment and config files name, whatever sessions are open. */
export function configuredProject(): ConfiguredProject {
  const fromEnv = envProject();
  if (fromEnv) return { project: fromEnv, source: "env" };
  const fromRepo = repoProject();
  if (fromRepo) return { project: fromRepo, source: "repo" };
  const fromStore = getConfigProject();
  if (fromStore) return { project: fromStore, source: "store" };
  return { project: DEFAULT_PROJECT, source: "none" };
}

/** The project for a tool call. */
export function resolveProject(explicit?: Project | null): Project {
  return explicit || getProject() || configuredProject().project;
}
