/**
 * Guard: credentials are read through readSecret() and its siblings in
 * src/services/license.ts (GIT-141).
 *
 * A direct environment read elsewhere misses the file a _FILE variable names and
 * the key `activate` saved, which is how `gitmem check` came to report no
 * embedding provider on a working install.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";

const SRC = join(__dirname, "../../src");
const NAMES = "(?:SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY|SUPABASE_KEY|OPENROUTER_API_KEY|OPENAI_API_KEY|GITMEM_API_KEY)(?:_FILE)?";

const DIRECT_READS = {
  /** `process.env.X`, `process.env?.["X"]`, the same through an alias named `env`, `const { X } = process.env`. */
  env: new RegExp(
    `\\benv(?:\\??\\.|(?:\\?\\.)?\\[\\s*["'\`])${NAMES}\\b|\\{[^}]*\\b${NAMES}\\b[^}]*\\}\\s*=\\s*[\\w.]*\\benv\\b`
  ),
  /** A name built at run time, which could be any of them. */
  computed: /\bprocess\.env(?:\?\.)?\[\s*(?!["'])/,
  /** The fields `activate` saves them in. */
  saved: /\.(?:supabase_url|supabase_key|openrouter_key|api_key)\b|\[\s*["'`](?:supabase_url|supabase_key|openrouter_key|api_key)["'`]\s*\](?!\s*as)/,
};
type DirectRead = keyof typeof DIRECT_READS;

/** The files that may, and why. The list should only shrink. */
const ALLOWED: Record<string, { reads: DirectRead[]; why: string }> = {
  "services/license.ts": { reads: ["computed"], why: "the resolver itself" },
  "commands/activate.ts": { reads: ["saved"], why: "saves what it resolved and offers to keep the saved values" },
};

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function directReads(source: string): DirectRead[] {
  // Comment lines name these freely; only code counts.
  const code = source.split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join("\n");
  return (Object.keys(DIRECT_READS) as DirectRead[]).filter((kind) => DIRECT_READS[kind].test(code));
}

describe("credentials are read through readSecret() (GIT-141)", () => {
  it("no src/ file outside the list reads one directly", () => {
    const found: Record<string, DirectRead[]> = {};
    for (const full of collectTsFiles(SRC)) {
      const reads = directReads(readFileSync(full, "utf-8"));
      if (reads.length > 0) found[relative(SRC, full).split("\\").join("/")] = reads;
    }

    const allowed = Object.fromEntries(Object.entries(ALLOWED).map(([file, { reads }]) => [file, reads]));
    expect(found, "use readSecret() from src/services/license.ts").toEqual(allowed);
  });

  it("would catch each way of reading one (self-test)", () => {
    expect(directReads("const k = process.env.OPENAI_API_KEY;")).toEqual(["env"]);
    expect(directReads('const k = process.env["GITMEM_API_KEY"];')).toEqual(["env"]);
    expect(directReads("const p = process.env.SUPABASE_URL_FILE;")).toEqual(["env"]);
    expect(directReads("const { SUPABASE_KEY } = process.env;")).toEqual(["env"]);
    expect(directReads("const k = process.env[name];")).toEqual(["computed"]);
    expect(directReads("const k = raw.openrouter_key;")).toEqual(["saved"]);
    expect(directReads("// process.env.OPENAI_API_KEY\nconst t = process.env.GITMEM_TIER;")).toEqual([]);
  });
});
