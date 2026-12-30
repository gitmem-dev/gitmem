/**
 * Unit tests for active-sessions.ts (GIT-19)
 *
 * Tests CRUD operations, atomic writes, stale pruning,
 * and corruption recovery using temp directories.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { setGitmemDir, clearGitmemDirCache } from "../../../src/services/gitmem-dir.js";
import {
  registerSession,
  unregisterSession,
  listActiveSessions,
  findSessionByHostPid,
  findSessionById,
  findResumableSessionOnDisk,
  pruneStale,
  migrateFromLegacy,
  resetMigrationFlag,
} from "../../../src/services/active-sessions.js";
import type { ActiveSessionEntry } from "../../../src/types/index.js";

let tmpDir: string;

function makeEntry(overrides: Partial<ActiveSessionEntry> = {}): ActiveSessionEntry {
  return {
    session_id: overrides.session_id || "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    agent: overrides.agent || "cli",
    started_at: overrides.started_at || new Date().toISOString(),
    hostname: overrides.hostname || os.hostname(),
    pid: overrides.pid ?? process.pid,
    project: overrides.project || "default",
  };
}

/**
 * Create per-session directory with session.json.
 *
 * GIT-89: session.json is now the identity source, not just a liveness sentinel
 * for pruneStale, so it carries the full record a real session_start writes.
 * Overrides let a test seed a session the registry has never heard of.
 */
function createSessionFile(sessionId: string, overrides: Record<string, unknown> = {}): void {
  const sessionDir = path.join(tmpDir, "sessions", sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionDir, "session.json"),
    JSON.stringify({
      session_id: sessionId,
      agent: "cli",
      started_at: new Date().toISOString(),
      hostname: os.hostname(),
      pid: process.pid,
      project: "default",
      ...overrides,
    })
  );
}

/** Seed a session that exists only on disk — no registry entry at all. */
function seedDiskOnlySession(sessionId: string, overrides: Record<string, unknown> = {}): void {
  createSessionFile(sessionId, overrides);
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitmem-test-"));
  setGitmemDir(tmpDir);
});

afterEach(() => {
  clearGitmemDirCache();
  resetMigrationFlag();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("registerSession", () => {
  it("creates registry file and adds entry when file does not exist", () => {
    const entry = makeEntry();
    registerSession(entry);

    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe(entry.session_id);
  });

  it("appends to existing registry", () => {
    const entry1 = makeEntry({ session_id: "11111111-1111-1111-1111-111111111111", pid: 1001 });
    const entry2 = makeEntry({ session_id: "22222222-2222-2222-2222-222222222222", pid: 1002 });

    registerSession(entry1);
    registerSession(entry2);

    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(2);
    expect(sessions.map((s) => s.session_id)).toContain(entry1.session_id);
    expect(sessions.map((s) => s.session_id)).toContain(entry2.session_id);
  });

  it("is idempotent — re-registering same session_id replaces entry", () => {
    const entry = makeEntry({ pid: 1001 });
    registerSession(entry);

    const updated = makeEntry({ pid: 1002 }); // same session_id, different pid
    registerSession(updated);

    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].pid).toBe(1002);
  });

  it("returns displaced session IDs when same hostname+pid registers new session", () => {
    const old = makeEntry({ session_id: "11111111-1111-1111-1111-111111111111", hostname: "host-a", pid: 100 });
    registerSession(old);

    const newer = makeEntry({ session_id: "22222222-2222-2222-2222-222222222222", hostname: "host-a", pid: 100 });
    const displaced = registerSession(newer);

    expect(displaced).toEqual(["11111111-1111-1111-1111-111111111111"]);
    expect(listActiveSessions()).toHaveLength(1);
    expect(listActiveSessions()[0].session_id).toBe("22222222-2222-2222-2222-222222222222");
  });

  it("does not displace a session of another project on the same hostname+pid (GIT-86)", () => {
    // One desktop process serves every chat: two projects share hostname+pid.
    registerSession(makeEntry({ session_id: "11111111-1111-1111-1111-111111111111", hostname: "host-a", pid: 100, project: "proj-x" }));
    const displaced = registerSession(
      makeEntry({ session_id: "22222222-2222-2222-2222-222222222222", hostname: "host-a", pid: 100, project: "proj-y" })
    );

    expect(displaced).toEqual([]);
    expect(listActiveSessions().map((s) => s.project).sort()).toEqual(["proj-x", "proj-y"]);
  });

  it("returns empty array when no sessions displaced", () => {
    const entry = makeEntry();
    const displaced = registerSession(entry);
    expect(displaced).toEqual([]);
  });

  it("returns empty array when re-registering same session_id", () => {
    const entry = makeEntry({ pid: 1001 });
    registerSession(entry);

    const updated = makeEntry({ pid: 1002 }); // same session_id
    const displaced = registerSession(updated);
    expect(displaced).toEqual([]); // same session_id = update, not displacement
  });

  it("creates registry file in existing .gitmem directory", () => {
    // The .gitmem dir must exist first (session_start creates it)
    const nestedDir = path.join(tmpDir, "sub", "deep");
    fs.mkdirSync(nestedDir, { recursive: true });
    setGitmemDir(nestedDir);

    registerSession(makeEntry());

    expect(fs.existsSync(path.join(nestedDir, "active-sessions.json"))).toBe(true);
  });
});

describe("unregisterSession", () => {
  it("removes session by ID and returns true", () => {
    const entry = makeEntry();
    registerSession(entry);

    const result = unregisterSession(entry.session_id);
    expect(result).toBe(true);
    expect(listActiveSessions()).toHaveLength(0);
  });

  it("returns false when session not found", () => {
    const result = unregisterSession("nonexistent-0000-0000-0000-000000000000");
    expect(result).toBe(false);
  });

  it("preserves other sessions in registry", () => {
    const entry1 = makeEntry({ session_id: "11111111-1111-1111-1111-111111111111", pid: 1001 });
    const entry2 = makeEntry({ session_id: "22222222-2222-2222-2222-222222222222", pid: 1002 });

    registerSession(entry1);
    registerSession(entry2);
    unregisterSession(entry1.session_id);

    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe(entry2.session_id);
  });
});

describe("listActiveSessions", () => {
  it("returns empty array when no registry file", () => {
    expect(listActiveSessions()).toEqual([]);
  });

  it("returns all registered sessions", () => {
    // Use different hostname+pid combos to avoid dedup
    registerSession(makeEntry({ session_id: "11111111-1111-1111-1111-111111111111", hostname: "host-a", pid: 100 }));
    registerSession(makeEntry({ session_id: "22222222-2222-2222-2222-222222222222", hostname: "host-b", pid: 200 }));
    registerSession(makeEntry({ session_id: "33333333-3333-3333-3333-333333333333", hostname: "host-c", pid: 300 }));

    expect(listActiveSessions()).toHaveLength(3);
  });

  it("returns empty array when registry is corrupted JSON", () => {
    fs.writeFileSync(path.join(tmpDir, "active-sessions.json"), "not json at all");
    expect(listActiveSessions()).toEqual([]);
  });

  it("returns empty array when registry fails Zod validation", () => {
    fs.writeFileSync(
      path.join(tmpDir, "active-sessions.json"),
      JSON.stringify({ sessions: [{ bad: "data" }] })
    );
    expect(listActiveSessions()).toEqual([]);
  });
});

describe("findSessionByHostPid", () => {
  it("finds matching session", () => {
    const entry = makeEntry({ hostname: "test-host", pid: 9999 });
    registerSession(entry);

    const found = findSessionByHostPid("test-host", 9999);
    expect(found).not.toBeNull();
    expect(found!.session_id).toBe(entry.session_id);
  });

  it("returns null when no match", () => {
    registerSession(makeEntry({ hostname: "test-host", pid: 9999 }));

    expect(findSessionByHostPid("other-host", 9999)).toBeNull();
    expect(findSessionByHostPid("test-host", 1111)).toBeNull();
  });

  it("with a project, matches only a session of that project (GIT-86)", () => {
    registerSession(makeEntry({ session_id: "11111111-1111-1111-1111-111111111111", hostname: "h", pid: 7, project: "proj-x" }));

    expect(findSessionByHostPid("h", 7, "proj-y")).toBeNull();
    expect(findSessionByHostPid("h", 7, "proj-x")?.session_id).toBe("11111111-1111-1111-1111-111111111111");
  });

  it("without a project, returns the most recently started session of the process (GIT-86)", () => {
    registerSession(makeEntry({ session_id: "22222222-2222-2222-2222-222222222222", hostname: "h", pid: 7, project: "proj-y", started_at: new Date().toISOString() }));
    registerSession(makeEntry({ session_id: "11111111-1111-1111-1111-111111111111", hostname: "h", pid: 7, project: "proj-x", started_at: new Date(Date.now() - 60_000).toISOString() }));

    expect(findSessionByHostPid("h", 7)?.session_id).toBe("22222222-2222-2222-2222-222222222222");
  });

  it("requires both hostname AND pid to match", () => {
    registerSession(makeEntry({ hostname: "host-A", pid: 100 }));
    registerSession(makeEntry({
      session_id: "22222222-2222-2222-2222-222222222222",
      hostname: "host-B",
      pid: 200,
    }));

    expect(findSessionByHostPid("host-A", 200)).toBeNull();
    expect(findSessionByHostPid("host-B", 100)).toBeNull();
  });
});

describe("findSessionById", () => {
  it("finds session by UUID", () => {
    const entry = makeEntry();
    registerSession(entry);

    const found = findSessionById(entry.session_id);
    expect(found).not.toBeNull();
    expect(found!.agent).toBe("cli");
  });

  it("returns null for unknown ID", () => {
    expect(findSessionById("00000000-0000-0000-0000-000000000000")).toBeNull();
  });
});

describe("pruneStale", () => {
  it("removes sessions older than 24 hours", () => {
    const stale = makeEntry({
      session_id: "11111111-1111-1111-1111-111111111111",
      started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), // 25h ago
      hostname: "other-host", // different host so PID check is skipped
      pid: 99999,
    });
    const fresh = makeEntry({
      session_id: "22222222-2222-2222-2222-222222222222",
      started_at: new Date().toISOString(),
    });

    registerSession(stale);
    registerSession(fresh);
    createSessionFile(stale.session_id); // session file exists but entry is old
    createSessionFile(fresh.session_id); // fresh session file

    const pruned = pruneStale();
    expect(pruned).toBe(1);

    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe(fresh.session_id);
  });

  it("keeps dead-PID sessions on this host for adoption (GIT-51)", () => {
    // A dead PID on this host is the signature of an MCP server restart, not a
    // dead session. Pruning it here deleted the session directory out from
    // under a session that was still running.
    const dead = makeEntry({
      session_id: "11111111-1111-1111-1111-111111111111",
      hostname: os.hostname(),
      pid: 99999999, // very unlikely to be a real PID
      started_at: new Date().toISOString(),
    });

    registerSession(dead);
    createSessionFile(dead.session_id); // file exists but PID is dead

    const pruned = pruneStale();
    expect(pruned).toBe(0);

    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe(dead.session_id);
    expect(fs.existsSync(path.join(tmpDir, "sessions", dead.session_id))).toBe(true);
  });

  it("keeps dead-PID sessions older than the old 2h adoption window (GIT-51)", () => {
    const oldDead = makeEntry({
      session_id: "11111111-1111-1111-1111-111111111111",
      hostname: os.hostname(),
      pid: 99999999,
      started_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), // 3h ago
    });

    registerSession(oldDead);
    createSessionFile(oldDead.session_id);

    expect(pruneStale()).toBe(0);
    expect(listActiveSessions()).toHaveLength(1);
  });

  it("keeps sessions with live PIDs", () => {
    const live = makeEntry({
      hostname: os.hostname(),
      pid: process.pid, // this process is alive
    });

    registerSession(live);
    createSessionFile(live.session_id);

    const pruned = pruneStale();
    expect(pruned).toBe(0);
    expect(listActiveSessions()).toHaveLength(1);
  });

  it("keeps sessions on different hosts regardless of PID", () => {
    const remote = makeEntry({
      hostname: "some-other-container",
      pid: 99999999, // dead PID but on different host
    });

    registerSession(remote);
    createSessionFile(remote.session_id);

    const pruned = pruneStale();
    expect(pruned).toBe(0);
    expect(listActiveSessions()).toHaveLength(1);
  });

  it("returns 0 when nothing to prune", () => {
    const entry = makeEntry();
    registerSession(entry);
    createSessionFile(entry.session_id);
    expect(pruneStale()).toBe(0);
  });

  it("prunes orphaned registry entries (session file missing, older than 1min)", () => {
    const orphaned = makeEntry({
      session_id: "11111111-1111-1111-1111-111111111111",
      started_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(), // 5 min ago, past grace period
      hostname: "other-host",
      pid: 99999,
    });

    registerSession(orphaned);
    // No createSessionFile() — this is the orphan scenario

    const pruned = pruneStale();
    expect(pruned).toBe(1);
    expect(listActiveSessions()).toHaveLength(0);
  });

  it("does NOT prune brand-new entries without session file (grace period)", () => {
    const brandNew = makeEntry({
      session_id: "11111111-1111-1111-1111-111111111111",
      started_at: new Date().toISOString(), // just now
      hostname: "other-host",
      pid: 99999,
    });

    registerSession(brandNew);
    // No session file, but entry is < 1 minute old

    const pruned = pruneStale();
    expect(pruned).toBe(0);
    expect(listActiveSessions()).toHaveLength(1);
  });

  it("cleans up orphaned session directories with no registry entry", () => {
    // Create a session dir that has no corresponding registry entry
    const orphanedId = "orphan01-0000-0000-0000-000000000000";
    const orphanDir = path.join(tmpDir, "sessions", orphanedId);
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, "session.json"), "{}");
    // Backdate the directory mtime to >1 hour ago
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(orphanDir, oldTime, oldTime);

    // Register a different session (so we have a non-empty registry)
    const active = makeEntry({ session_id: "22222222-2222-2222-2222-222222222222" });
    registerSession(active);
    createSessionFile(active.session_id);

    pruneStale();

    // Orphan directory should be cleaned up
    expect(fs.existsSync(orphanDir)).toBe(false);
    // Active session should remain
    expect(listActiveSessions()).toHaveLength(1);
  });

  it("does NOT remove recent orphaned directories (< 1 hour)", () => {
    const orphanedId = "orphan01-0000-0000-0000-000000000000";
    const orphanDir = path.join(tmpDir, "sessions", orphanedId);
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, "session.json"), "{}");
    // Directory is brand new (default mtime = now)

    pruneStale();

    // Should not be removed — too recent
    expect(fs.existsSync(orphanDir)).toBe(true);
  });

  it("cleans up session directories for pruned sessions", () => {
    const sessionId = "11111111-1111-1111-1111-111111111111";
    const sessionDir = path.join(tmpDir, "sessions", sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "session.json"), "{}");

    registerSession(
      makeEntry({
        session_id: sessionId,
        started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
        hostname: "other-host",
      })
    );

    pruneStale();

    expect(fs.existsSync(sessionDir)).toBe(false);
  });
});

describe("findResumableSessionOnDisk (GIT-89)", () => {
  const DEAD_PID = 99999999;

  it("resolves a session the registry has lost entirely", () => {
    // The GIT-89 regression. Observed in the field: active-sessions.json holding
    // {"sessions": []} with intact sessions/<id>/session.json beside it. Every
    // registry-gated path answered "no session" while the evidence sat on disk.
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", { pid: DEAD_PID });
    expect(listActiveSessions()).toHaveLength(0);

    const resolved = findResumableSessionOnDisk();

    expect(resolved).not.toBeNull();
    expect(resolved!.session_id).toBe("11111111-1111-1111-1111-111111111111");
    expect(resolved!.pid).toBe(process.pid);
  });

  it("repairs the registry from what it found on disk", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", { pid: DEAD_PID });

    findResumableSessionOnDisk();

    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe("11111111-1111-1111-1111-111111111111");
    expect(sessions[0].pid).toBe(process.pid);
  });

  it("writes the rebound pid back to session.json so the next scan is a fast path", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", { pid: DEAD_PID });

    findResumableSessionOnDisk();

    const raw = fs.readFileSync(
      path.join(tmpDir, "sessions", "11111111-1111-1111-1111-111111111111", "session.json"),
      "utf-8"
    );
    expect(JSON.parse(raw).pid).toBe(process.pid);
  });

  it("preserves accumulated session state when rebinding the pid", () => {
    // session.json accumulates surfaced_scars (recall) and threads
    // (session_start). Rewriting the file from a registry entry would drop them.
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      pid: DEAD_PID,
      surfaced_scars: [{ scar_id: "abc123", scar_title: "keep me" }],
      threads: [{ id: "t1", status: "open" }],
    });

    findResumableSessionOnDisk();

    const data = JSON.parse(
      fs.readFileSync(
        path.join(tmpDir, "sessions", "11111111-1111-1111-1111-111111111111", "session.json"),
        "utf-8"
      )
    );
    expect(data.surfaced_scars).toHaveLength(1);
    expect(data.surfaced_scars[0].scar_id).toBe("abc123");
    expect(data.threads).toHaveLength(1);
  });

  it("takes the own-pid fast path without adopting", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", { pid: process.pid });

    const resolved = findResumableSessionOnDisk();

    expect(resolved!.session_id).toBe("11111111-1111-1111-1111-111111111111");
    expect(resolved!.pid).toBe(process.pid);
  });

  it("resolves a session older than 2 hours", () => {
    // The old ADOPT_THRESHOLD_MS window was shorter than a normal working
    // session, so long sessions — the ones that most need recovery — were
    // excluded from it.
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      pid: DEAD_PID,
      started_at: new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString(),
    });

    expect(findResumableSessionOnDisk()?.session_id).toBe("11111111-1111-1111-1111-111111111111");
  });

  it("adopts at most one session — never leaves two rows sharing hostname+pid", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      pid: 99999998,
      started_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    seedDiskOnlySession("22222222-2222-2222-2222-222222222222", {
      pid: DEAD_PID,
      started_at: new Date().toISOString(),
    });

    const resolved = findResumableSessionOnDisk();

    // Most recently started wins — deterministic, not directory-listing order.
    expect(resolved!.session_id).toBe("22222222-2222-2222-2222-222222222222");

    const mine = listActiveSessions().filter(
      (s) => s.hostname === os.hostname() && s.pid === process.pid
    );
    expect(mine).toHaveLength(1);
    expect(mine[0].session_id).toBe("22222222-2222-2222-2222-222222222222");
  });

  it("never claims a session owned by another live process", () => {
    // GIT-20: never resume another process's session. This is what keeps
    // GIT-19..23 multi-session resolution intact now that PID is not identity.
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      pid: process.ppid, // alive, and not us (pid 1 is not alive on Windows)
    });

    expect(findResumableSessionOnDisk()).toBeNull();
  });

  it("resolves its own orphan while leaving a live neighbour alone", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      pid: process.ppid, // another live server's session
      started_at: new Date().toISOString(),
    });
    seedDiskOnlySession("22222222-2222-2222-2222-222222222222", {
      pid: DEAD_PID,
      started_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });

    const resolved = findResumableSessionOnDisk();

    expect(resolved!.session_id).toBe("22222222-2222-2222-2222-222222222222");

    // The live neighbour's file is untouched.
    const neighbour = JSON.parse(
      fs.readFileSync(
        path.join(tmpDir, "sessions", "11111111-1111-1111-1111-111111111111", "session.json"),
        "utf-8"
      )
    );
    expect(neighbour.pid).toBe(process.ppid);
  });

  it("ignores sessions from other hosts", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      hostname: "some-other-container",
      pid: DEAD_PID,
    });

    expect(findResumableSessionOnDisk()).toBeNull();
  });

  it("ignores sessions past the 24h stale horizon", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      pid: DEAD_PID,
      started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    });

    expect(findResumableSessionOnDisk()).toBeNull();
  });

  it("ignores a registry entry with no session file on disk", () => {
    // Inverted from the GIT-51 version: the registry is no longer evidence.
    registerSession(
      makeEntry({
        session_id: "11111111-1111-1111-1111-111111111111",
        hostname: os.hostname(),
        pid: DEAD_PID,
      })
    );

    expect(findResumableSessionOnDisk()).toBeNull();
  });

  it("refuses a session.json whose id disagrees with its directory name", () => {
    // A hand-copied or hand-edited directory. Resolving it would bind this
    // process to the wrong session id.
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", {
      session_id: "99999999-9999-9999-9999-999999999999",
      pid: DEAD_PID,
    });

    expect(findResumableSessionOnDisk()).toBeNull();
  });

  it("skips a corrupt session.json without failing the scan", () => {
    const badDir = path.join(tmpDir, "sessions", "11111111-1111-1111-1111-111111111111");
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, "session.json"), "{ not json");

    seedDiskOnlySession("22222222-2222-2222-2222-222222222222", { pid: DEAD_PID });

    expect(findResumableSessionOnDisk()?.session_id).toBe(
      "22222222-2222-2222-2222-222222222222"
    );
  });

  it("with a project, never resolves a session of another project (GIT-86)", () => {
    seedDiskOnlySession("11111111-1111-1111-1111-111111111111", { project: "proj-x" });
    seedDiskOnlySession("22222222-2222-2222-2222-222222222222", { project: "proj-y", pid: DEAD_PID });

    expect(findResumableSessionOnDisk("proj-z")).toBeNull();
    expect(findResumableSessionOnDisk("proj-x")?.session_id).toBe("11111111-1111-1111-1111-111111111111");
    // proj-y's orphan is adoptable for proj-y and left alone by the proj-x lookup above.
    expect(findResumableSessionOnDisk("proj-y")?.session_id).toBe("22222222-2222-2222-2222-222222222222");
  });

  it("returns null when there is nothing on disk", () => {
    expect(findResumableSessionOnDisk()).toBeNull();
  });
});

describe("registry corruption recovery", () => {
  it("handles empty file gracefully", () => {
    fs.writeFileSync(path.join(tmpDir, "active-sessions.json"), "");
    expect(listActiveSessions()).toEqual([]);

    // Can still write after corruption
    registerSession(makeEntry());
    expect(listActiveSessions()).toHaveLength(1);
  });

  it("handles malformed JSON gracefully", () => {
    fs.writeFileSync(path.join(tmpDir, "active-sessions.json"), "{broken json");
    expect(listActiveSessions()).toEqual([]);
  });

  it("handles valid JSON that fails Zod validation", () => {
    fs.writeFileSync(
      path.join(tmpDir, "active-sessions.json"),
      JSON.stringify({ sessions: "not-an-array" })
    );
    expect(listActiveSessions()).toEqual([]);
  });
});

describe("atomic write behavior", () => {
  it("does not leave temp files on success", () => {
    registerSession(makeEntry());

    const files = fs.readdirSync(tmpDir);
    const tmpFiles = files.filter((f) => f.endsWith(".tmp"));
    expect(tmpFiles).toHaveLength(0);
  });

  it("produces valid JSON after register and unregister", () => {
    const entry = makeEntry();
    registerSession(entry);
    unregisterSession(entry.session_id);

    const raw = fs.readFileSync(path.join(tmpDir, "active-sessions.json"), "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.sessions).toEqual([]);
  });
});

describe("migrateFromLegacy", () => {
  it("migrates old active-session.json to new format", () => {
    const oldData = {
      session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      agent: "CLI",
      started_at: "2026-02-09T10:00:00.000Z",
      project: "default",
      surfaced_scars: [{ scar_id: "test", scar_title: "Test scar" }],
    };
    fs.writeFileSync(path.join(tmpDir, "active-session.json"), JSON.stringify(oldData, null, 2));

    const result = migrateFromLegacy();
    expect(result).toBe(true);

    // Registry should exist with one entry
    const sessions = listActiveSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe(oldData.session_id);
    expect(sessions[0].agent).toBe("cli");

    // Per-session directory should exist
    const sessionFile = path.join(tmpDir, "sessions", oldData.session_id, "session.json");
    expect(fs.existsSync(sessionFile)).toBe(true);
    const sessionData = JSON.parse(fs.readFileSync(sessionFile, "utf-8"));
    expect(sessionData.surfaced_scars).toHaveLength(1);

    // Old file renamed to .migrated
    expect(fs.existsSync(path.join(tmpDir, "active-session.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "active-session.json.migrated"))).toBe(true);
  });

  it("skips migration when new registry already exists", () => {
    // Create both old and new files
    fs.writeFileSync(path.join(tmpDir, "active-session.json"), JSON.stringify({ session_id: "old-id" }));
    fs.writeFileSync(path.join(tmpDir, "active-sessions.json"), JSON.stringify({ sessions: [] }));

    const result = migrateFromLegacy();
    expect(result).toBe(false);

    // Old file should NOT be renamed
    expect(fs.existsSync(path.join(tmpDir, "active-session.json"))).toBe(true);
  });

  it("skips migration when old file does not exist", () => {
    const result = migrateFromLegacy();
    expect(result).toBe(false);
  });

  it("skips migration when old file has no session_id", () => {
    fs.writeFileSync(path.join(tmpDir, "active-session.json"), JSON.stringify({ agent: "CLI" }));

    const result = migrateFromLegacy();
    expect(result).toBe(false);

    // Old file should remain (no rename)
    expect(fs.existsSync(path.join(tmpDir, "active-session.json"))).toBe(true);
  });

  it("is idempotent — second call returns false", () => {
    fs.writeFileSync(
      path.join(tmpDir, "active-session.json"),
      JSON.stringify({ session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", agent: "CLI" })
    );

    expect(migrateFromLegacy()).toBe(true);
    // Reset would normally not happen in production — flag prevents re-run
    // But even without reset, calling again returns false because registry now exists
    resetMigrationFlag();
    expect(migrateFromLegacy()).toBe(false); // registry exists, old file renamed
  });

  it("fills in missing hostname and pid from current process", () => {
    const oldData = {
      session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      agent: "DAC",
      started_at: "2026-02-09T10:00:00.000Z",
      project: "default",
      // No hostname or pid — pre-GIT-20 format
    };
    fs.writeFileSync(path.join(tmpDir, "active-session.json"), JSON.stringify(oldData));

    migrateFromLegacy();

    const sessions = listActiveSessions();
    expect(sessions[0].hostname).toBe(os.hostname());
    expect(sessions[0].pid).toBe(process.pid);
  });
});
