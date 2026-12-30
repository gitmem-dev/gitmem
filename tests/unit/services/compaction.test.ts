import { describe, expect, it } from "vitest";
import { groupAlike, reasonsFor, type Comparable, type UsageRow } from "../../../src/services/compaction.js";
import { CompactionSuggestionsParamsSchema } from "../../../src/schemas/compaction-suggestions.js";

const item = (id: string, title: string, group = "scar", text = title): Comparable => ({ id, title, text, group });
const ids = (groups: Array<{ ids: string[] }>) => groups.map((g) => [...g.ids].sort());

describe("records that say nearly the same", () => {
  const walrus = [
    item("a", "Walrus queue drops jobs when the disk is full"),
    item("b", "Walrus queue drops jobs once the disk is full"),
  ];

  it("groups them, and leaves other subjects alone", async () => {
    const groups = await groupAlike([...walrus, item("c", "Rotate the signing key every quarter")]);
    expect(ids(groups)).toEqual([["a", "b"]]);
    expect(groups[0].by).toBe("words");
  });

  it("does not group a scar with a win, or records that share only everyday words", async () => {
    expect(await groupAlike([walrus[0], { ...walrus[1], group: "win" }])).toEqual([]);
    expect(await groupAlike([item("a", "You should always check this before you do it"), item("b", "Always do the check before this one")])).toEqual([]);
  });

  it("does not chain: every member is alike to the one in the middle", async () => {
    // Each neighbour is 0.8 alike, the ends only 0.28.
    const at = (angle: number) => [Math.cos(angle), Math.sin(angle)];
    const step = Math.acos(0.8);
    const items = ["a", "b", "c", "d"].map((id) => item(id, "otter retry storms"));
    const vectors = new Map(items.map((it, n) => [it.id, at(n * step)]));
    const groups = await groupAlike(items, vectors);
    expect(ids(groups)).toEqual([["a", "b", "c"]]);
    expect(groups[0].by).toBe("meaning");
    expect(groups[0].similarity).toBeCloseTo(0.8);
  });

  it("goes by meaning when both have embeddings, but wants shared words too", async () => {
    const far = new Map([["a", [1, 0]], ["b", [0, 1]]]);
    const near = new Map([["a", [1, 0]], ["b", [1, 0]]]);
    expect(await groupAlike(walrus, far)).toEqual([]);
    expect(await groupAlike(walrus, near)).toHaveLength(1);
    expect(await groupAlike([walrus[0], item("b", "Rotate the signing key")], near)).toEqual([]);
    // Embeddings of another size cannot be compared, so words decide.
    expect((await groupAlike(walrus, new Map([["a", [1, 0]], ["b", [1, 0, 0]]])))[0].by).toBe("words");
  });

  it.each([
    ["Russian", "Очередь теряет задания, когда диск заполнен", "Меняйте ключ подписи каждый квартал"],
    ["Japanese", "ディスクが一杯になるとキューがジョブを失う", "署名鍵は四半期ごとに更新する"],
    ["Greek", "Η ουρά χάνει εργασίες όταν γεμίζει ο δίσκος", "Αλλάξτε το κλειδί υπογραφής κάθε τρίμηνο"],
  ])("compares %s too", async (_, title, other) => {
    expect(ids(await groupAlike([item("a", title), item("b", title), item("c", other)]))).toEqual([["a", "b"]]);
  });

  it("lets the server answer other calls while it compares", async () => {
    let turns = 0;
    const timer = setInterval(() => turns++, 0);
    await groupAlike(Array.from({ length: 600 }, (_, n) => item(`${n}`, `lesson ${n} about the queue when the disk is full`)));
    clearInterval(timer);
    expect(turns).toBeGreaterThan(3);
  });

  it("compares 1500 records in a few seconds", async () => {
    const items = Array.from({ length: 1500 }, (_, n) => item(`${n}`, `lesson ${n % 97} about topic ${n % 89}`, "scar", `word${n} `.repeat(3) + "retry the queue when the disk is full and the lease is lost"));
    const vector = Array.from({ length: 1536 }, () => 1 / Math.sqrt(1536));
    const started = Date.now();
    await groupAlike(items, new Map(items.map((i) => [i.id, vector])));
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});

describe("what agents said", () => {
  const A = "aaaaaaaa-1111-4111-8111-111111111111";
  const B = "bbbbbbbb-1111-4111-8111-111111111111";
  const said = (words: string, at = "2026-05-01", type = "acknowledged", id = A): UsageRow => ({
    scar_id: id, reference_type: type, reference_context: `Some title (N_A): ${words}`, surfaced_at: at,
  });
  const kinds = (rows: UsageRow[]) => (reasonsFor(rows, [A, B]).get(A) ?? []).map((r) => r.kind);

  it.each([
    ["This was fixed in PR #42 last week", "fixed"],
    ["The table no longer exists after the rewrite", "fixed"],
    ["Already resolved by the new lock", "fixed"],
    ["That is about a different project, not this one", "elsewhere"],
    ["Scar bbbbbbbb corrects this: the limit is per user", "corrected"],
  ])("%s → %s", (words, kind) => expect(kinds([said(words)])).toEqual([kind]));

  it.each([
    "This change only touches the docs",
    "I fixed the typo the scar warns about",
    "Commit cccccccc has nothing to do with it",
    "aaaaaaaa is about queues and there is no queue here",
  ])("%s → nothing", (words) => expect(kinds([said(words)])).toEqual([]));

  it("a remark is dropped once the scar was applied after it", () => {
    const applied = (at: string): UsageRow => ({ scar_id: A, reference_type: "explicit", reference_context: null, surfaced_at: at });
    expect(kinds([said("no longer true", "2026-05-01"), applied("2026-06-01")])).toEqual([]);
    expect(kinds([said("no longer true", "2026-05-01"), applied("2026-04-01")])).toEqual(["fixed"]);
  });

  it("a scar confirmed as applying and refuted later in the session was not applied", () => {
    const row = { ...said("", "2026-05-01", "explicit"), reference_context: "Some title (REFUTED): this is no longer true" };
    expect(kinds([row])).toEqual(["fixed"]);
    expect(kinds([{ ...row, reference_context: "Some title (OBEYED): the lock is no longer needed here" }])).toEqual([]);
  });

  it("reads records from older versions, which hold no reason", () => {
    expect(kinds([{ ...said(""), reference_context: "Some title (N_A)" }, { ...said(""), reference_context: null }])).toEqual([]);
  });

  it("newest remark first, and a title with brackets does not confuse it", () => {
    const rows = [
      said("no longer applies, old", "2026-01-01"),
      { ...said(""), surfaced_at: "2026-02-01", reference_context: "Fixed in (v2): x (REFUTED): obsolete since v3" },
    ];
    expect(reasonsFor(rows, [A, B]).get(A)!.map((r) => r.quote)).toEqual(["obsolete since v3", "no longer applies, old"]);
  });
});

it.each([[{}, true], [{ kind: "decisions", limit: 50 }, true], [{ limit: 51 }, false], [{ kind: "threads" }, false]])(
  "parameters %j are accepted: %s", (params, ok) => {
    expect(CompactionSuggestionsParamsSchema.safeParse(params).success).toBe(ok);
  });
