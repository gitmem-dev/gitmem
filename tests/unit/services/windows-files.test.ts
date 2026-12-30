/**
 * GIT-136: files another process has open.
 *
 * Windows refuses to replace or delete an open file for as long as it is open:
 * a hook reading session.json, a second server, a virus scanner. gitmem treated
 * the first refusal as final, so confirm_scars could answer "could not write
 * session file" and one contended lock could fail a tool call.
 *
 * Real files. Only the refusal itself is imitated: renameSync, unlinkSync and
 * openSync throw the code Windows gives, a set number of times.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as os from "os";
import * as path from "path";

const refuse = vi.hoisted(() => ({ rename: 0, unlink: 0, lock: 0, code: "EPERM", target: "", calls: 0 }));

vi.mock("fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("fs")>();
  const refusal = () => {
    refuse.calls++;
    return Object.assign(new Error(`${refuse.code}: operation not permitted`), { code: refuse.code });
  };
  const fs = {
    ...real,
    renameSync: (a: string, b: string) => {
      if (String(b).endsWith(refuse.target) && refuse.rename-- > 0) throw refusal();
      return real.renameSync(a, b);
    },
    unlinkSync: (p: string) => {
      if (String(p).endsWith(".lock") && refuse.unlink-- > 0) throw refusal();
      return real.unlinkSync(p);
    },
    openSync: (p: string, ...rest: unknown[]) => {
      if (String(p).endsWith(".lock") && refuse.lock-- > 0) throw refusal();
      return (real.openSync as (...a: unknown[]) => number)(p, ...rest);
    },
  };
  return { ...fs, default: fs }; // session-state.ts imports the default
});

import * as fs from "fs";
import { replaceFileSync, isWindowsBusyError } from "../../../src/services/windows-files.js";
import { acquireLockSync, releaseLockSync } from "../../../src/services/file-lock.js";
import { setGitmemDir, clearGitmemDirCache } from "../../../src/services/gitmem-dir.js";
import { addConfirmations, setCurrentSession, clearCurrentSession } from "../../../src/services/session-state.js";
import { registerSession, listActiveSessions } from "../../../src/services/active-sessions.js";

const realPlatform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { value, configurable: true });

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-win-files-"));
  file = path.join(dir, "data.json");
  fs.writeFileSync(file, "old");
  Object.assign(refuse, { rename: 0, unlink: 0, lock: 0, code: "EPERM", target: "", calls: 0 });
});

afterEach(() => {
  setPlatform(realPlatform);
  Object.assign(refuse, { rename: 0, unlink: 0, lock: 0 });
  clearCurrentSession();
  clearGitmemDirCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("replaceFileSync", () => {
  const tmp = () => {
    const t = `${file}.tmp`;
    fs.writeFileSync(t, "new");
    return t;
  };

  it.each(["EPERM", "EACCES", "EBUSY"])("Windows: tries again after %s", (code) => {
    setPlatform("win32");
    Object.assign(refuse, { rename: 2, code });
    replaceFileSync(tmp(), file);
    expect(fs.readFileSync(file, "utf-8")).toBe("new");
  });

  it("Windows: gives up when the file stays open, and leaves no temp file", () => {
    setPlatform("win32");
    refuse.rename = 1000;
    const t = tmp();
    expect(() => replaceFileSync(t, file)).toThrow(/EPERM/);
    expect(fs.readFileSync(file, "utf-8")).toBe("old");
    expect(fs.existsSync(t)).toBe(false);
  });

  it("elsewhere: EPERM is a real refusal, reported at once", () => {
    setPlatform("linux");
    refuse.rename = 1000;
    expect(() => replaceFileSync(tmp(), file)).toThrow(/EPERM/);
    expect(refuse.calls).toBe(1);
  });

  it("only those codes count as busy", () => {
    setPlatform("win32");
    expect(isWindowsBusyError(Object.assign(new Error(), { code: "ENOENT" }))).toBe(false);
    expect(isWindowsBusyError(new Error("no code"))).toBe(false);
  });
});

describe("the lock file", () => {
  const lock = () => path.join(dir, "x.lock");

  it("Windows: a lock still being deleted by its last holder is waited for", () => {
    setPlatform("win32");
    refuse.lock = 3;
    acquireLockSync(lock(), 2000, 5);
    expect(fs.existsSync(lock())).toBe(true);
  });

  it("Windows: a folder that refuses for good is still reported", () => {
    setPlatform("win32");
    refuse.lock = 1_000_000;
    expect(() => acquireLockSync(lock(), 100, 5)).toThrow(/Failed to create lock file/);
  });

  it("Windows: releasing tries again, so the lock is not left behind", () => {
    setPlatform("win32");
    acquireLockSync(lock());
    refuse.unlink = 2;
    releaseLockSync(lock());
    expect(fs.existsSync(lock())).toBe(false);
  });
});

describe("the callers", () => {
  it("Windows: a confirmation is saved although something had session.json open", () => {
    setPlatform("win32");
    const id = "12345678-1234-4234-8234-123456789abc";
    setGitmemDir(dir);
    const sessionFile = path.join(dir, "sessions", id, "session.json");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, JSON.stringify({ session_id: id, pid: process.pid, confirmations: [] }));
    setCurrentSession({ sessionId: id, agent: "cli", startedAt: new Date(), surfacedScars: [] } as never);

    Object.assign(refuse, { rename: 2, target: "session.json" });
    const reason = addConfirmations([
      { scar_id: "s1", scar_title: "t", decision: "N_A", evidence: "does not apply to this task", confirmed_at: new Date().toISOString() },
    ]);

    expect(refuse.calls).toBe(2);
    expect(reason).toBeNull();
    expect(JSON.parse(fs.readFileSync(sessionFile, "utf-8")).confirmations).toHaveLength(1);
  });

  it("Windows: the session registry is replaced whole, not rewritten in place", () => {
    setPlatform("win32");
    setGitmemDir(dir);
    const registry = path.join(dir, "active-sessions.json");
    const inode = () => fs.statSync(registry, { bigint: true }).ino;
    const add = (session_id: string, pid: number) =>
      registerSession({ session_id, agent: "cli", started_at: new Date().toISOString(), hostname: os.hostname(), pid, project: "p" });
    add("11111111-1111-4111-8111-111111111111", process.ppid);
    const before = inode();
    Object.assign(refuse, { rename: 2, target: "active-sessions.json" });
    add("22222222-2222-4222-8222-222222222222", process.pid);
    expect(listActiveSessions()).toHaveLength(2);
    expect(inode()).not.toBe(before); // a rewrite in place keeps the inode
  });
});
