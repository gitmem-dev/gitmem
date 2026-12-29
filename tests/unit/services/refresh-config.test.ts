/** GitHub issue 65: the refresh settings. 0 refreshed every minute, and a huge or invalid value every millisecond. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../../src/services/config.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function load(env: Record<string, string>) {
  for (const [k, v] of Object.entries({ SUPABASE_URL: "", GITMEM_CACHE_TTL_MINUTES: "", GITMEM_STALE_CHECK: "", ...env })) vi.stubEnv(k, v);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const config = loadConfig();
  return { config, log: spy.mock.calls.flat().join("\n") };
}

describe("GITMEM_CACHE_TTL_MINUTES", () => {
  it.each([
    ["", 15], ["1", 1], ["60", 60], ["1440", 1440], ["10080", 10080], // used as given
    ["0", 1], ["-5", 1], ["40000", 10080], ["999999999", 10080],      // limited
    ["abc", 15], ["15m", 15],                                         // not a number: the default
  ])("%j is %i minutes, and the log shows the value in use", (value, minutes) => {
    const { config, log } = load({ GITMEM_CACHE_TTL_MINUTES: value });
    expect(config.cacheTtlMinutes).toBe(minutes);
    expect(log).toContain(`Cache TTL: ${minutes} minutes`);
    expect(log.includes("GITMEM_CACHE_TTL_MINUTES")).toBe(value !== "" && value !== String(minutes));
  });
});

describe("GITMEM_STALE_CHECK", () => {
  it.each([["", true], ["true", true], ["false", false], ["False", false], ["FALSE ", false]])("%j is %s", (value, on) => {
    expect(load({ GITMEM_STALE_CHECK: value }).config.staleCheckEnabled).toBe(on);
  });
});
