/**
 * GIT-147: retiring records when the store misbehaves, and carrying
 * retirements from the free tier to Pro. The normal paths run against real
 * stores in tests/e2e/git-147-retire-records.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

type Row = Record<string, unknown>;
const store = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  failPatchOf: null as string | null,
  pro: true,
}));

vi.mock("../../../src/services/tier.js", async (original) => ({
  ...(await original<object>()),
  hasSupabase: () => store.pro,
  getTableName: (name: string) => `gitmem_${name}`,
}));
vi.mock("../../../src/services/store-columns.js", () => ({ supportedColumns: async () => new Set() }));
vi.mock("../../../src/services/supabase-client.js", () => {
  const matches = (row: Row, filters: Record<string, string>) =>
    Object.entries(filters).every(([key, value]) => {
      if (value.startsWith("cs.{")) return ((row[key] as string[]) ?? []).includes(value.slice(4, -1));
      if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(String(row[key]));
      return String(row[key]) === value.replace(/^eq\./, "");
    });
  const query = async (table: string, options: { filters?: Record<string, string> } = {}) =>
    (store.tables[table] ?? []).filter((r) => matches(r, options.filters ?? {}));
  return {
    safeInFilter: (ids: string[]) => `in.(${ids.join(",")})`,
    directQuery: query,
    directQueryAll: query,
    directUpsert: async (table: string, row: Row) => {
      (store.tables[table] ??= []).push(row);
      return row;
    },
    directPatch: async (table: string, filters: Record<string, string>, change: Row) => {
      if (store.failPatchOf === table) throw new Error("patch refused");
      const rows = (store.tables[table] ?? []).filter((r) => matches(r, filters));
      rows.forEach((r) => Object.assign(r, change));
      return { count: rows.length, rows };
    },
  };
});

import {
  describeRetirement,
  findRecord,
  getRetirements,
  getAmendments,
  reopenBatch,
  replaceRecord,
  reopenRecord,
  retireBatch,
  resolveRecord,
  retireReplaced,
} from "../../../src/services/record-lifecycle.js";
import { searchTerms } from "../../../src/services/decision-store.js";
import { recallExcludedTypes } from "../../../src/services/config.js";
import { migrateLocalToSupabase } from "../../../src/commands/migrate-local.js";
import { ListDecisionsParamsSchema } from "../../../src/schemas/list-decisions.js";
import { RetireRecordParamsSchema } from "../../../src/schemas/retire-record.js";

const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const links = () => store.tables.knowledge_triples ?? [];

beforeEach(() => {
  store.pro = true;
  store.failPatchOf = null;
  store.tables = {
    gitmem_learnings: [1, 2, 3].map((n) => ({ id: id(n), title: `scar ${n}`, project: "p", is_active: true })),
    gitmem_decisions: [{ id: id(4), title: "decision", project: "p" }],
  };
});

describe("retiring when the store refuses the second write", () => {
  it("leaves no link saying a scar is retired while recall still shows it", async () => {
    store.failPatchOf = "gitmem_learnings";
    await expect(resolveRecord(await findRecord(id(1)), "fixed")).rejects.toThrow("patch refused");
    expect((await getRetirements([id(1)])).size).toBe(0);

    store.failPatchOf = null;
    await resolveRecord(await findRecord(id(1)), "fixed");
    expect((await getRetirements([id(1)])).get(id(1))).toMatchObject({ evidence: "fixed", replaced_by: null });
  });

  it("names the records a new one could not retire", async () => {
    store.failPatchOf = "gitmem_learnings";
    const result = await retireReplaced([await findRecord(id(1)), await findRecord(id(4))], id(2));
    expect(result.failed).toEqual([id(1)]);
    expect(result.lines[0]).toMatch(/NOT retired.*retire_record/);
    expect(result.lines[1]).toMatch(/^Replaces/);
  });
});

describe("retiring several at once", () => {
  const records = async (...ns: number[]) => Promise.all(ns.map((n) => findRecord(id(n))));
  const activeLinks = () => links().filter((l) => l.source_type === "lifecycle");

  it("changes nothing when one of them cannot be retired", async () => {
    await resolveRecord(await findRecord(id(2)), "earlier");
    await expect(retireBatch(await records(1, 2), { evidence: "fixed" })).rejects.toThrow(/already/);
    expect(activeLinks()).toHaveLength(1);
    expect(store.tables.gitmem_learnings[0].is_active).toBe(true);
  });

  it("brings back the ones already done when the store fails part way", async () => {
    // Decisions need no second write, so the first succeeds and the scar fails.
    store.failPatchOf = "gitmem_learnings";
    await expect(retireBatch(await records(4, 1), { evidence: "fixed" })).rejects.toThrow("patch refused");
    expect((await getRetirements([id(4), id(1)])).size).toBe(0);
  });

  it("undoes only its own batch, and leaves out what was already reopened", async () => {
    const first = await retireBatch(await records(1, 2), { evidence: "fixed" });
    const second = await retireBatch(await records(3), { evidence: "fixed" });
    await reopenRecord(await findRecord(id(1)));
    expect((await reopenBatch(first)).records.map((r) => r.id)).toEqual([id(2)]);
    expect([...(await getRetirements([1, 2, 3].map(id))).keys()]).toEqual([id(3)]);
    await expect(reopenBatch(first)).rejects.toThrow(/Nothing is retired/);
    await expect(reopenBatch("x},is_active.eq.(1")).rejects.toThrow(/not a batch ID/);
    expect((await reopenBatch(second.toUpperCase())).records).toHaveLength(1);
  });
});

it("says how far an undo got when the store fails part way", async () => {
  const batch = await retireBatch([await findRecord(id(4)), await findRecord(id(1))], { evidence: "fixed" });
  store.failPatchOf = "gitmem_learnings";
  await expect(reopenBatch(batch)).rejects.toThrow(/1 of 2 were reopened.*again.*patch refused/);
  store.failPatchOf = null;
  expect((await reopenBatch(batch)).records.map((r) => r.id)).toEqual([id(1)]);
});

it("undoes the rest of a batch when a record of it was deleted from the store", async () => {
  const batch = await retireBatch([await findRecord(id(1)), await findRecord(id(2)), await findRecord(id(4))], { evidence: "fixed" });
  store.tables.gitmem_learnings = store.tables.gitmem_learnings.filter((r) => r.id !== id(1));
  const { records, missing } = await reopenBatch(batch);
  expect(records.map((r) => r.id)).toEqual([id(2), id(4)]);
  expect(missing).toEqual([id(1)]);
  await expect(reopenBatch(batch)).rejects.toThrow(/no longer in the store/);
});

describe("amendments", () => {
  it("ignores a link it cannot read, and reads text over several lines", async () => {
    const row = (n: number, subject: string) => ({
      id: `${n}`, subject, predicate: "influenced_by", object: id(4), source_type: "amendment", event_time: `2026-01-0${n}`,
    });
    store.tables.knowledge_triples = [row(1, "something else"), row(2, `Amended by ${id(1)}: one\ntwo`)];
    expect(await getAmendments([id(4)])).toEqual(new Map([[id(4), [{ by: id(1), what_changed: "one\ntwo", at: "2026-01-02" }]]]));
  });
});

describe("links left behind", () => {
  it("a scar reactivated by other means can be retired again, with one link in force", async () => {
    await resolveRecord(await findRecord(id(1)), "first");
    store.tables.gitmem_learnings[0].is_active = true;
    await resolveRecord(await findRecord(id(1)), "second");
    expect(links().filter((l) => l.source_type === "lifecycle")).toHaveLength(1);
    expect((await getRetirements([id(1)])).get(id(1))?.evidence).toBe("second");
  });

  it("a circle already in the store does not hang the check", async () => {
    for (const [a, b] of [[2, 3], [3, 2]]) {
      (store.tables.knowledge_triples ??= []).push({
        id: `${a}`, subject: id(a), predicate: "supersedes", object: id(b), source_type: "lifecycle", event_time: "2026-01-01",
      });
    }
    await replaceRecord(await findRecord(id(1)), await findRecord(id(2)));
    expect((await getRetirements([id(1)])).get(id(1))?.replaced_by).toBe(id(2));
  });

  it("an archived scar, which has no link, can be reopened", async () => {
    store.tables.gitmem_learnings[0].is_active = false;
    await reopenRecord(await findRecord(id(1)));
    expect(store.tables.gitmem_learnings[0].is_active).toBe(true);
  });
});

describe("parameters", () => {
  it.each([
    [{ id: "a" }, false],
    [{ id: "a", evidence: " " }, false],
    [{ id: "a", evidence: "x", replaced_by: "b" }, false],
    [{ id: "a", evidence: "x" }, true],
    [{ id: "a", replaced_by: "b" }, true],
    [{ ids: ["a", "b"], replaced_by: "c" }, true],
    [{ id: "a", ids: ["b"], replaced_by: "c" }, false],
    [{ ids: [], evidence: "x" }, false],
    [{ evidence: "x" }, false],
  ])("retire_record %j is accepted: %s", (params, ok) => {
    expect(RetireRecordParamsSchema.safeParse(params).success).toBe(ok);
  });

  it.each([["2026-02-28", true], ["2026-02-30", false], ["2026-13-01", false], ["yesterday", false]])(
    "since %s is accepted: %s", (since, ok) => {
      expect(ListDecisionsParamsSchema.safeParse({ since }).success).toBe(ok);
    });

  it("search terms cannot carry filter syntax", () => {
    expect(searchTerms("price),id.eq.(1,*%_\"x")).toEqual(["price", "id", "eq", "1", "x"]);
    expect(searchTerms("what did we decide about pricing")).toEqual(["pric"]);
    expect(searchTerms("payments")).toEqual(["payment"]);
    expect(searchTerms("retries")).toEqual(["retries"]);
    expect(searchTerms("to be")).toEqual(["to", "be"]);
  });

  it("long evidence is shortened in lists", () => {
    const text = describeRetirement({ replaced_by: null, evidence: "x".repeat(200), at: "" });
    expect(text.length).toBeLessThan(100);
  });
});

describe("GITMEM_RECALL_WINS", () => {
  afterAll(() => vi.unstubAllEnvs());
  it("is on by default, off for false, and the call decides over it", () => {
    vi.stubEnv("GITMEM_RECALL_WINS", "");
    expect(recallExcludedTypes()).toEqual([]);
    expect(recallExcludedTypes(false)).toEqual(["win"]);
    vi.stubEnv("GITMEM_RECALL_WINS", "False");
    expect(recallExcludedTypes()).toEqual(["win"]);
    expect(recallExcludedTypes(true)).toEqual([]);
  });
});

describe("free to Pro upgrade", () => {
  it("sends the retirements to knowledge_triples, without the table prefix", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-147-unit-"));
    const link = {
      id: id(9), subject: id(2), predicate: "supersedes", object: id(1), source_type: "lifecycle",
      source_id: null, event_time: "2026-12-30T00:00:00Z", project: "p",
    };
    fs.writeFileSync(path.join(dir, "knowledge_triples.json"), JSON.stringify([link]));
    const sent: Array<{ url: string; body: Row }> = [];
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(null, { status: 201 });
    });
    try {
      const result = await migrateLocalToSupabase({
        supabaseUrl: "https://store.example", supabaseKey: "k", gitmemDir: dir, onProgress: () => {},
      });
      expect(result.migrated.knowledge_triples).toBe(1);
      expect(sent).toEqual([{ url: "https://store.example/rest/v1/knowledge_triples", body: link }]);
    } finally {
      vi.unstubAllGlobals();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
