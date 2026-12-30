/**
 * GIT-147: a damaged file in the free store is reported, never taken for an
 * empty one, and never overwritten. Plus what compaction_suggestions proposes
 * from a local store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { resetTier } from "../../../src/services/tier.js";
import { resetStorage } from "../../../src/services/storage.js";
import { getLocalFileStorage, resetLocalFileStorage } from "../../../src/services/local-file-storage.js";
import { clearGitmemDirCache, setGitmemDir } from "../../../src/services/gitmem-dir.js";
import { compactionSuggestions } from "../../../src/tools/compaction-suggestions.js";
import { listDecisions } from "../../../src/services/decision-store.js";
import { log } from "../../../src/tools/log.js";
import { retireRecord } from "../../../src/tools/retire-record.js";
import { sessionClose } from "../../../src/tools/session-close.js";
import { RetireRecordParamsSchema } from "../../../src/schemas/retire-record.js";

let dir: string;
const file = (name: string) => path.join(dir, `${name}.json`);
const uuid = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const learning = (n: number, title: string) => ({
  id: uuid(n), title, description: "", learning_type: "scar", severity: "high", project: "p", is_active: true, created_at: `2026-01-01T00:00:${n % 60}Z`,
});
const decision = (n: number) => ({ id: uuid(n), title: `Decision ${n}`, decision: "x", project: "p", decision_date: "2026-01-01", created_at: "2026-01-01" });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-damage-"));
  vi.stubEnv("GITMEM_TIER", "free");
  resetTier();
  resetStorage();
  resetLocalFileStorage();
  setGitmemDir(dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearGitmemDirCache();
  resetTier();
  resetStorage();
  resetLocalFileStorage();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a damaged file", () => {
  const half = JSON.stringify([learning(1, "Walrus")]).slice(0, -20);

  it("is an error in every tool that reads it, and stays as it is", async () => {
    fs.writeFileSync(file("learnings"), half);
    const suggestions = await compactionSuggestions({ project: "p" });
    expect(suggestions).toMatchObject({ success: false, error: expect.stringContaining("damaged") });
    expect(suggestions.display).not.toContain("Nothing to suggest");
    const page = await log({ project: "p" });
    expect(page.error).toContain("damaged");
    expect(page.display).not.toContain("No entries");
    await expect(getLocalFileStorage().keywordSearch("walrus")).rejects.toThrow(/damaged/);
    await expect(getLocalFileStorage().upsert("learnings", learning(2, "New"))).rejects.toThrow(/learnings\.json is damaged.*move it away/);
    expect(fs.readFileSync(file("learnings"), "utf-8")).toBe(half);
  });

  it("does not bring retired decisions back, or lose the other retirements", async () => {
    fs.writeFileSync(file("decisions"), JSON.stringify([1, 2].map(decision)));
    expect((await retireRecord({ id: uuid(1), evidence: "gone" })).success).toBe(true);
    const broken = fs.readFileSync(file("knowledge_triples"), "utf-8").slice(0, -5);
    fs.writeFileSync(file("knowledge_triples"), broken);
    await expect(listDecisions({ project: "p" })).rejects.toThrow(/damaged/);
    expect((await retireRecord({ id: uuid(2), evidence: "gone" })).success).toBe(false);
    expect(fs.readFileSync(file("knowledge_triples"), "utf-8")).toBe(broken);
  });

  it("an empty file has nothing to lose, and a linked file stays a link", async () => {
    const real = path.join(dir, "elsewhere.json");
    fs.writeFileSync(real, "");
    fs.symlinkSync(real, file("learnings"));
    await getLocalFileStorage().upsert("learnings", learning(1, "Walrus"));
    expect(fs.lstatSync(file("learnings")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, "utf-8"))).toHaveLength(1);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

it("a large group of duplicates gets a call that retire_record accepts", async () => {
  fs.writeFileSync(file("learnings"), JSON.stringify(Array.from({ length: 60 }, (_, n) => learning(n + 1, "Walrus queue drops jobs when the disk is full"))));
  const { suggestions } = await compactionSuggestions({ project: "p" });
  expect(suggestions).toHaveLength(1);
  const ids = suggestions[0].apply.match(/ids: \[(.*)\]/)![1].split(", ").map((s) => JSON.parse(s));
  expect(RetireRecordParamsSchema.safeParse({ ids, evidence: "x" }).success).toBe(true);
  expect(suggestions[0].why).toContain("first 50");
});

it("closing a session the store does not know files it under the configured project (GIT-140)", async () => {
  vi.stubEnv("GITMEM_PROJECT", "api");
  const session_id = uuid(7);
  expect((await sessionClose({ session_id, close_type: "quick" })).success).toBe(true);
  expect(JSON.parse(fs.readFileSync(file("sessions"), "utf-8"))).toEqual([expect.objectContaining({ id: session_id, project: "api" })]);
});
