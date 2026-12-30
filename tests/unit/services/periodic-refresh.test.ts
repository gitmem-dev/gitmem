/**
 * GitHub issue 65: the periodic refresh downloaded the whole index on every
 * tick, 4 times an hour for the life of every server, changed or not.
 *
 * Store mocked at the supabase-client boundary; the disk cache, the index and
 * the timer are real (temp GITMEM_DIR, fake clock).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const store = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; title: string; description: string; severity: string; learning_type: string; updated_at: string; embedding: number[] }>,
  down: false,
  calls: { fingerprint: 0, manifest: 0, rowsById: 0, bulk: 0 },
}));
const sorted = () => [...store.rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
const answer = <T>(value: T): T => {
  if (store.down) throw new TypeError("fetch failed: ECONNRESET");
  return value;
};

vi.mock("../../../src/services/supabase-client.js", () => ({
  isConfigured: () => true,
  getSupabaseUrl: () => "https://venue.example.supabase.co",
  getLearningsFingerprint: vi.fn(async () => {
    store.calls.fingerprint++;
    return store.down ? { count: -1, latestUpdatedAt: null } : { count: store.rows.length, latestUpdatedAt: sorted()[0]?.updated_at ?? null };
  }),
  loadLearningsManifest: vi.fn(async () => { store.calls.manifest++; return answer(sorted().map(({ id, updated_at }) => ({ id, updated_at }))); }),
  loadLearningsByIds: vi.fn(async (ids: string[]) => { store.calls.rowsById += ids.length; return answer(sorted().filter((r) => ids.includes(r.id))); }),
  loadScarsWithEmbeddings: vi.fn(async () => { store.calls.bulk++; return answer(sorted().map((r) => ({ ...r }))); }),
  directQuery: vi.fn(async () => []),
}));

const ts = (n: number) => new Date(Date.UTC(2026, 8, 21, 0, 0, n)).toISOString();
const row = (i: number, at = i) => ({
  id: `id-${i}`, title: `scar ${i}`, description: "d", severity: "medium", learning_type: "scar",
  updated_at: ts(at), embedding: Array.from({ length: 1536 }, (_, k) => Math.sin(i + k)),
});

let dir: string;
let startup: typeof import("../../../src/services/startup.js");
let search: typeof import("../../../src/services/local-vector-search.js");

async function startServer(): Promise<void> {
  vi.resetModules();
  startup = await import("../../../src/services/startup.js");
  search = await import("../../../src/services/local-vector-search.js");
  expect((await startup.initializeGitMem()).success).toBe(true);
  store.calls = { fingerprint: 0, manifest: 0, rowsById: 0, bulk: 0 };
  startup.startPeriodicRefresh(15);
}
const ticks = (n: number) => vi.advanceTimersByTimeAsync(n * 15 * 60_000 + 1000);

beforeEach(async () => {
  vi.useFakeTimers({
    now: new Date("2026-12-28T12:00:00Z"),
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-refresh-"));
  vi.stubEnv("GITMEM_DIR", dir);
  vi.stubEnv("GITMEM_TIER", "pro");
  vi.stubEnv("SUPABASE_URL", "https://venue.example.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "k");
  vi.stubEnv("GITMEM_SEARCH_MODE", "local");
  vi.stubEnv("GITMEM_CACHE_TTL_MINUTES", "");
  vi.stubEnv("GITMEM_VECTOR_DISK_CACHE", "");
  store.down = false;
  store.rows = Array.from({ length: 20 }, (_, i) => row(i));
});
afterEach(() => {
  startup.stopPeriodicRefresh();
  startup.resetReloadRetry();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("periodic refresh (GitHub issue 65)", () => {
  it("an unchanged store costs one fingerprint per tick and no rows, and the index stays fresh", async () => {
    await startServer();
    await ticks(8); // two hours
    expect(store.calls).toEqual({ fingerprint: 8, manifest: 0, rowsById: 0, bulk: 0 });
    expect(search.getCacheMetadata()).toMatchObject({ scarCount: 20, isStale: false });
  });

  it("the same holds with the disk cache turned off", async () => {
    vi.stubEnv("GITMEM_VECTOR_DISK_CACHE", "0");
    await startServer();
    await ticks(4);
    expect(store.calls).toMatchObject({ manifest: 0, rowsById: 0, bulk: 0 });
  });

  it("another process's new and edited learnings arrive, costing only their rows", async () => {
    await startServer();
    store.rows.push(row(20, 100));
    store.rows[3] = { ...row(3, 101), title: "edited elsewhere" };
    await ticks(1);
    expect(store.calls).toMatchObject({ manifest: 1, rowsById: 2, bulk: 0 });
    expect(search.getLocalVectorSearch().getScarCount()).toBe(21);
    await ticks(3);
    expect(store.calls).toMatchObject({ manifest: 1, rowsById: 2, bulk: 0 });
  });

  it("an archived learning leaves the index", async () => {
    await startServer();
    store.rows.shift();
    await ticks(1);
    expect(search.getLocalVectorSearch().getScarCount()).toBe(19);
    expect(store.calls.bulk).toBe(0);
  });

  it("an unreachable store keeps the index, and later changes still arrive", async () => {
    await startServer();
    store.down = true;
    await ticks(1);
    expect(search.getLocalVectorSearch().getScarCount()).toBe(20);
    store.down = false;
    store.rows.push(row(20, 100));
    await ticks(1);
    expect(search.getLocalVectorSearch().getScarCount()).toBe(21);
  });

  it("a flush the user asks for still downloads everything", async () => {
    await startServer();
    await startup.flushCache();
    expect(store.calls.bulk).toBe(1);
  });
});
