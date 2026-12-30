/** GIT-147: a scar fades when it keeps being dismissed. A critical one must not. */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/services/embedding.js", async (original) => ({
  ...(await original<object>()),
  embed: async () => Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)),
  isEmbeddingAvailable: () => true,
}));

import { LocalVectorSearch } from "../../../src/services/local-vector-search.js";

const axis = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0));

const scar = (id: string, severity: string, decay_multiplier?: number) => ({
  id, title: id, description: "d", severity, counter_arguments: [], embedding: axis, decay_multiplier,
});

describe("fading", () => {
  it("ranks a faded scar lower, unless it is critical", async () => {
    const index = new LocalVectorSearch();
    await index.initialize([scar("faded", "high", 0.5), scar("critical", "critical", 0.5), scar("fresh", "high")] as never);
    const found = await index.search("anything", 5);
    const score = (id: string) => found.find((r) => r.id === id)?.similarity;
    expect(score("fresh")).toBeCloseTo(1);
    expect(score("critical")).toBeCloseTo(1);
    expect(score("faded")).toBeCloseTo(0.5);
    expect(found.find((r) => r.id === "critical")?.decay_multiplier).toBe(1);
  });
});
