/**
 * GIT-136: places that assumed POSIX paths, line endings or commands.
 *
 * Each test sets process.platform or feeds a Windows value, so it checks the
 * Windows branch on any machine. They imitate Windows; the windows-latest job
 * in ci.yml is what runs the suite there.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CacheService, defaultCacheDir } from "../../src/services/cache.js";
import { chunkDocument } from "../../src/services/doc-chunker.js";
import { findClientPid } from "../../src/services/process-identity.js";
import { findMostRecentTranscript } from "../../src/tools/session-close.js";
import { anonymizePath } from "../../src/diagnostics/anonymizer.js";
import { sanitizeFeedbackText } from "../../src/services/feedback-sanitizer.js";

const realPlatform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { value, configurable: true });

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-win-paths-"));
});
afterEach(() => {
  setPlatform(realPlatform);
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock("node:fs");
  vi.doUnmock("path");
  vi.doUnmock("os");
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("result cache", () => {
  it("Windows: file names hold no character Windows forbids, and results come back", async () => {
    setPlatform("win32");
    const cache = new CacheService(dir);
    const a = cache.scarSearchKey("one", "default", 5);
    const b = cache.scarSearchKey("two", "default", 5);
    await cache.setResult(a, ["first"], 60_000);
    await cache.setResult(b, ["second"], 60_000);

    const names = fs.readdirSync(path.join(dir, "results"));
    expect(names).toHaveLength(2);
    for (const n of names) expect(n).not.toMatch(/[<>:"|?*\\/]/);
    expect((await cache.getResult(a))?.data).toEqual(["first"]);
    expect((await cache.getResult(b))?.data).toEqual(["second"]);
  });

  it("without HOME the default folder is under USERPROFILE, not a shared /tmp", () => {
    vi.stubEnv("GITMEM_CACHE_DIR", "");
    vi.stubEnv("HOME", "");
    vi.stubEnv("USERPROFILE", dir);
    expect(defaultCacheDir()).toBe(path.join(dir, ".cache", "gitmem"));
  });
});

describe("transcript folder", () => {
  const transcriptIn = (folder: string) => {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    const f = path.join(dir, folder, "t.jsonl");
    fs.writeFileSync(f, "{}\n");
    return f;
  };

  it("finds the folder Claude Code makes for a Windows path", () => {
    const f = transcriptIn("C--Users-me-my-app");
    expect(findMostRecentTranscript(dir, "my.app", "C:\\Users\\me\\my.app")).toBe(f);
  });

  it("finds it for a POSIX path with a dot, and still by the old name", () => {
    const f = transcriptIn("-Users-me--worktrees-a");
    expect(findMostRecentTranscript(dir, "a", "/Users/me/.worktrees/a")).toBe(f);
    const g = transcriptIn("-srv-my.app");
    expect(findMostRecentTranscript(dir, "x", "/srv/my.app")).toBe(g);
  });
});

describe("documents with CRLF line endings", () => {
  it("are split at the same headers as with LF", () => {
    const body = "Enough words here to be longer than the smallest chunk that is kept. ".repeat(4);
    const lf = `# Title\n\n## First\n\n${body}\n\n## Second\n\n${body}\n`;
    const doc = (content: string) => ({ absolute_path: "/d/a.md", relative_path: "a.md", content, hash: "h" });
    const expected = chunkDocument(doc(lf));
    expect(expected.map((c) => c.section_title)).toEqual(expect.arrayContaining(["First", "Second"]));
    expect(chunkDocument(doc(lf.replace(/\n/g, "\r\n")))).toEqual(expected);
  });
});

describe("process and machine detection", () => {
  it("Windows: the client is unknown rather than guessed, and can be named", () => {
    setPlatform("win32");
    expect(findClientPid(process.pid)).toBeNull();
    expect(findClientPid(process.pid, "4242")).toBe(4242);
  });

  it("Windows: a client with no entrypoint is local although there is no /tmp", async () => {
    vi.doMock("node:fs", async (importOriginal) => {
      const real = await importOriginal<typeof import("fs")>();
      return {
        ...real,
        accessSync: (p: string, mode?: number) => {
          if (p === "/tmp") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return real.accessSync(p, mode);
        },
      };
    });
    vi.resetModules();
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "");
    // On Linux the temp folder is /tmp itself, which this test takes away.
    vi.stubEnv("TMPDIR", process.cwd());
    const { detectAgent } = await import("../../src/services/agent-detection.js");
    setPlatform("win32");
    expect(detectAgent().agent).toBe("local");
  });
});

describe("home folders in reports and messages", () => {
  it("a Windows home on any drive is removed", () => {
    expect(anonymizePath("D:\\Users\\Jane\\code")).toBe("~\\code");
    expect(sanitizeFeedbackText("at D:\\Users\\Jane\\code")).not.toContain("Jane");
  });

  it("init shows a Windows home as ~", async () => {
    vi.doMock("path", () => ({ ...path.win32, default: path.win32 }));
    vi.doMock("os", () => ({ ...os, homedir: () => "C:\\Users\\Jane" }));
    vi.resetModules();
    const { displayPath } = await import("../../bin/gitmem-root.js");
    expect(displayPath("C:\\Users\\Jane\\.gitmem")).toBe("~\\.gitmem");
    expect(displayPath("C:\\Users\\Janet\\.gitmem")).toBe("C:\\Users\\Janet\\.gitmem");
  });
});
