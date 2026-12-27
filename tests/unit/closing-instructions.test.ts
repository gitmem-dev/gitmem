/**
 * GIT-137: the text that tells an agent how to close, and the code that reads
 * the close, say the same thing.
 *
 * Every init template sent the payload to `.gitmem/closing-payload.json` for
 * three months after the server stopped reading it there, so every standard
 * close by the instructions took two calls. The Stop hook asked 7 questions
 * and named one field the server does not know; the templates asked 9.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { CLOSING_QUESTIONS, normalizeReflectionKeys } from "../../src/constants/closing-questions.js";
import { TOOLS } from "../../src/tools/definitions.js";
import { validateToolArgs } from "../../src/schemas/registry.js";
import { validateSessionClose } from "../../src/services/compliance-validator.js";
import type { SessionCloseParams } from "../../src/types/index.js";

const ROOT = join(__dirname, "../..");
const read = (f: string) => readFileSync(join(ROOT, f), "utf-8");
const TEMPLATES = ["CLAUDE.md.template", "cursorrules.template", "windsurfrules.template", "copilot-instructions.template"];
const HOOK = "hooks/scripts/session-close-check.sh";
const KEYS = CLOSING_QUESTIONS.map((q) => q.key);
const SID = "393adb34-a80c-4c3a-b71a-bc0053b7a7ea";

/** Every payload path named in a text, e.g. `.gitmem/closing-payload.json`. */
const payloadPaths = (text: string) => text.match(/[^\s`"'(]*closing-payload[^\s`"')]*/g) ?? [];

/** The session_close call a template shows, parsed. */
function exampleCall(template: string): Record<string, unknown> {
  const blocks = [...read(template).matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  const call = blocks.find((b) => b.includes("closing_reflection"));
  if (!call) throw new Error(`${template} shows no session_close call`);
  return { ...JSON.parse(call), session_id: SID };
}

function mdxFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((f) => {
    const p = `${dir}/${f}`;
    return statSync(join(ROOT, p)).isDirectory() ? mdxFiles(p) : p.endsWith(".mdx") ? [p] : [];
  });
}

describe("closing instructions match session_close (GIT-137)", () => {
  // The server reads <store>/sessions/<session_id>/closing-payload.json. That
  // path needs a session id, so fixed text cannot name it: it names none.
  it.each([...TEMPLATES, HOOK])("%s names no payload file", (file) => {
    expect(payloadPaths(read(file))).toEqual([]);
  });

  it("no docs page says to write .gitmem/closing-payload.json", () => {
    // The changelog page describes past releases.
    const pages = mdxFiles("apps/docs/content/docs").filter((f) => !f.endsWith("changelog.mdx"));
    expect(pages.length).toBeGreaterThan(20);
    for (const page of pages) {
      for (const p of payloadPaths(read(page))) expect(`${page}: ${p}`).toMatch(/sessions\/<[a-z_-]+>\/closing-payload\.json$|: closing-payload\.json$/);
    }
  });

  it.each([...TEMPLATES, HOOK])("%s asks the questions session_close knows, by their field names", (file) => {
    const text = read(file);
    expect(text).toContain(`answer these ${KEYS.length} `.replace("answer", text.includes("ANSWER these") ? "ANSWER" : "answer"));
    const asked = [...text.matchAll(/- Q(\d) `?(\w+)`?: /g)].map((m) => [Number(m[1]), m[2]]);
    expect(asked).toEqual(CLOSING_QUESTIONS.map((q) => [q.number, q.key]));
  });

  it.each(TEMPLATES)("%s: the call it shows is accepted as it stands", (file) => {
    const call = exampleCall(file);
    expect(call.close_type).toBe("standard");
    expect(Object.keys(call.closing_reflection as object)).toEqual(KEYS);
    expect(validateToolArgs("session_close", call)).toBeNull();

    // task_completion is stamped by session_close; everything else is in the call.
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    const result = validateSessionClose({
      ...call,
      task_completion: { questions_displayed_at: iso(-5000), reflection_completed_at: iso(-5000), human_asked_at: iso(-5000), human_response_at: iso(0), human_response: "none" },
    } as unknown as SessionCloseParams);
    expect(result.errors).toEqual([]);
  });

  it.each(["session_close", "gitmem-sc", "gm-close"])("%s declares every field the templates pass, and sends nobody to a file", (name) => {
    const tool = TOOLS.find((t) => t.name === name)!;
    const props = tool.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>;
    for (const field of Object.keys(exampleCall(TEMPLATES[0]))) expect(props).toHaveProperty(field);
    expect(Object.keys(props.closing_reflection.properties!)).toEqual(KEYS);
    expect(payloadPaths(JSON.stringify(tool))).toEqual([]);
  });

  it("the older names for Q8 and Q9 land in the right fields", () => {
    expect(normalizeReflectionKeys({ q8_human_style: "a", q9_dynamic: "b" })).toEqual({ collaborative_dynamic: "a", rapport_notes: "b" });
  });
});
