/**
 * Free-tier recall returned something for every plan: BM25 scores are relative,
 * so the best hit is always 1.0, even when it shares only "the" with the plan.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { sharesTopic } from "../../../src/services/bm25.js";
import { LocalFileStorage } from "../../../src/services/local-file-storage.js";
import { recallExcludesStarters } from "../../../src/services/config.js";
import { LocalVectorSearch } from "../../../src/services/local-vector-search.js";
import { persistScarsForHooks } from "../../../src/services/startup.js";
import { setGitmemDir, clearGitmemDirCache } from "../../../src/services/gitmem-dir.js";

// Pro stores have no is_starter column: a starter is known by its id alone.
const STARTER_ID: string = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../../schema/starter-scars.json"), "utf-8"))[0].id;
const PRO_STARTER = { id: STARTER_ID, title: "Starter", description: "d", severity: "high", learning_type: "scar" };
const PRO_OWN = { id: "aaaaaaaa-0000-4000-8000-000000000001", title: "Own", description: "d", severity: "high", learning_type: "scar" };

const WEBHOOK = {
  id: "own-webhook", title: "Payment webhook retries forever on a 500", keywords: ["stripe"],
  description: "The handler retries when the provider returns a 500 and floods the queue",
};
const MIGRATION = {
  id: "starter-migration", title: "Database Migration Without Rollback Plan", keywords: ["migration", "rollback"],
  description: "Always write the rollback before you run the migration", is_starter: true,
};

describe("sharesTopic", () => {
  it("accepts one distinctive word in the title or keywords", () => {
    expect(sharesTopic("update the webhook", WEBHOOK)).toBe(true);
    expect(sharesTopic("call Stripe", WEBHOOK)).toBe(true);
  });
  it("accepts two distinctive words in the description, not one", () => {
    expect(sharesTopic("the provider floods us", WEBHOOK)).toBe(true);
    expect(sharesTopic("pick a hosting provider", WEBHOOK)).toBe(false);
  });
  it("rejects common words, however many match", () => {
    expect(sharesTopic("make it so that you can always do this before the other", MIGRATION)).toBe(false);
  });
  it("counts a repeated word once", () => {
    expect(sharesTopic("provider provider provider", WEBHOOK)).toBe(false);
  });
});

describe("keywordSearch options", () => {
  let dir: string;
  let storage: LocalFileStorage;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-relevance-"));
    fs.writeFileSync(path.join(dir, "learnings.json"), JSON.stringify([WEBHOOK, MIGRATION]));
    storage = new LocalFileStorage(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ids = async (q: string, o = {}) => (await storage.keywordSearch(q, 5, o)).map((r) => r.id);

  it("onTopic drops a match on common words; without it, search still finds it", async () => {
    const plan = "write the README before you leave";
    expect(await ids(plan)).toContain("starter-migration");
    expect(await ids(plan, { onTopic: true })).toEqual([]);
  });
  it("onTopic keeps a real match", async () => {
    expect(await ids("change the webhook handler", { onTopic: true })).toEqual(["own-webhook"]);
  });
  it("excludeStarters leaves out the ones init added", async () => {
    expect(await ids("run a database migration")).toContain("starter-migration");
    expect(await ids("run a database migration", { excludeStarters: true })).toEqual([]);
  });
});

describe("GITMEM_RECALL_STARTERS", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("shows starters by default; false hides them; the call wins over the setting", () => {
    vi.stubEnv("GITMEM_RECALL_STARTERS", "");
    expect(recallExcludesStarters()).toBe(false);
    vi.stubEnv("GITMEM_RECALL_STARTERS", "False");
    expect(recallExcludesStarters()).toBe(true);
    expect(recallExcludesStarters(true)).toBe(false);
    vi.stubEnv("GITMEM_RECALL_STARTERS", "true");
    expect(recallExcludesStarters(false)).toBe(true);
  });
});

describe("starters on Pro", () => {
  it("vector search leaves them out when asked", async () => {
    const search = new LocalVectorSearch();
    const embedding = Array.from({ length: 1536 }, () => 0.1);
    vi.spyOn(search as unknown as { _embed: () => Promise<number[]> }, "_embed").mockResolvedValue(embedding);
    await search.initialize([{ ...PRO_STARTER, embedding }, { ...PRO_OWN, embedding }] as never);
    expect((await search.search("anything", 5)).map((r) => r.id).sort()).toEqual([STARTER_ID, PRO_OWN.id].sort());
    expect((await search.search("anything", 5, { excludeStarters: true })).map((r) => r.id)).toEqual([PRO_OWN.id]);
  });

  it("the prompt hook's cache follows GITMEM_RECALL_STARTERS", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-starters-hook-"));
    const cached = () => JSON.parse(fs.readFileSync(path.join(dir, "cache", "hook-scars.json"), "utf8")).map((s: { id: string }) => s.id);
    try {
      setGitmemDir(dir);
      vi.stubEnv("GITMEM_RECALL_STARTERS", "");
      persistScarsForHooks([PRO_STARTER, PRO_OWN]);
      expect(cached()).toEqual([STARTER_ID, PRO_OWN.id]);
      vi.stubEnv("GITMEM_RECALL_STARTERS", "false");
      persistScarsForHooks([PRO_STARTER, PRO_OWN]);
      expect(cached()).toEqual([PRO_OWN.id]);
    } finally {
      vi.unstubAllEnvs();
      clearGitmemDirCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
