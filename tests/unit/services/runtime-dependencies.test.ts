import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * GIT-146: people ship gitmem inside images that get scanned, and cannot
 * upgrade our dependencies themselves. zod below 4.6.6 has GHSA-mrhx-c7xc-m3w5,
 * and an MCP SDK below 1.23.0 brings its own zod 3 along.
 */
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../package.json"), "utf8"));
const floor = (range: string) => range.replace(/^[^\d]*/, "").split(".").map(Number);
const atLeast = (range: string, min: number[]) => {
  const have = floor(range);
  const i = min.findIndex((part, n) => have[n] !== part);
  return i === -1 || have[i] > min[i];
};

describe("runtime dependency floors", () => {
  it("does not allow a zod that scanners flag", () => {
    expect(atLeast(pkg.dependencies.zod, [4, 6, 6])).toBe(true);
    expect(atLeast(pkg.dependencies["@modelcontextprotocol/sdk"], [1, 23, 0])).toBe(true);
  });

  it("does not depend on uuid, which Node replaces", () => {
    expect(pkg.dependencies).not.toHaveProperty("uuid");
  });
});
