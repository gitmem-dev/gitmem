/**
 * Advisory File Lock (GIT-24)
 *
 * Uses O_CREAT | O_EXCL for atomic lock file creation — the standard
 * POSIX advisory lock pattern. Zero dependencies.
 *
 * Lock file: .gitmem/active-sessions.lock
 *
 * Stale lock detection: if a lock file is older than STALE_THRESHOLD_MS,
 * the holder likely crashed. We break the stale lock and retry.
 */

import * as fs from "fs";
import * as os from "os";
import { isWindowsBusyError, retryWhileBusySync } from "./windows-files.js";

const STALE_THRESHOLD_MS = 30_000; // 30 seconds — critical section takes <10ms
// A lock file is empty for an instant between being created and being filled in,
// so one that cannot be read is only given up on when it stays that way.
const UNREADABLE_THRESHOLD_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_RETRY_MS = 25;
// GIT-136: on Windows, creating a lock file whose previous holder is still
// deleting it fails with EPERM, not EEXIST. That passes quickly; a folder
// nobody may write to gives the same code and must still be reported.
const WINDOWS_BUSY_LIMIT_MS = 1_000;

interface LockContents {
  pid: number;
  hostname: string;
  acquired_at: string;
}

/**
 * Synchronous sleep using Atomics.wait on a SharedArrayBuffer.
 * More precise than busy-wait, doesn't block the event loop for other threads.
 */
function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  const arr = new Int32Array(buf);
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Check if a lock file is stale (holder likely crashed).
 */
function isLockStale(lockPath: string): boolean {
  try {
    const raw = fs.readFileSync(lockPath, "utf-8");
    const contents: LockContents = JSON.parse(raw);
    const age = Date.now() - new Date(contents.acquired_at).getTime();
    return age > STALE_THRESHOLD_MS;
  } catch {
    return ageOf(lockPath) > UNREADABLE_THRESHOLD_MS;
  }
}

/** Milliseconds since the file was written. 0 when it is gone: there is nothing to break. */
function ageOf(file: string): number {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Remove a stale lock, one process at a time. Two that both found it stale
 * would otherwise each remove "it", the second one the lock the first had just
 * taken.
 */
function breakStaleLock(lockPath: string): void {
  const breaker = `${lockPath}.break`;
  try {
    fs.closeSync(fs.openSync(breaker, "wx"));
  } catch {
    // Another process is at it, or died there.
    if (ageOf(breaker) > UNREADABLE_THRESHOLD_MS) fs.rmSync(breaker, { force: true });
    return;
  }
  try {
    if (isLockStale(lockPath)) fs.unlinkSync(lockPath);
  } catch {
    // Released in the meantime.
  } finally {
    fs.rmSync(breaker, { force: true });
  }
}

/**
 * Acquire an advisory file lock synchronously.
 *
 * Uses O_CREAT | O_EXCL to atomically create the lock file.
 * Retries with sleep until timeout. Breaks stale locks.
 *
 * @throws Error if lock cannot be acquired within timeout
 */
export function acquireLockSync(
  lockPath: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  retryMs: number = DEFAULT_RETRY_MS
): void {
  const started = Date.now();
  const deadline = started + timeoutMs;

  while (true) {
    try {
      // O_CREAT | O_EXCL | O_WRONLY — fails with EEXIST if file exists
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      const contents: LockContents = {
        pid: process.pid,
        hostname: os.hostname(),
        acquired_at: new Date().toISOString(),
      };
      fs.writeSync(fd, JSON.stringify(contents));
      fs.closeSync(fd);
      return;
    } catch (err: unknown) {
      const error = err as NodeJS.ErrnoException;
      if (isWindowsBusyError(error) && Date.now() - started < Math.min(timeoutMs, WINDOWS_BUSY_LIMIT_MS)) {
        sleepSync(retryMs);
        continue;
      }
      if (error.code !== "EEXIST") {
        throw new Error(`[file-lock] Failed to create lock file ${lockPath}: ${error.message}`);
      }

      // Lock file exists — check if we already hold it (reentrance detection)
      try {
        const raw = fs.readFileSync(lockPath, "utf-8");
        const holder: LockContents = JSON.parse(raw);
        if (holder.pid === process.pid && holder.hostname === os.hostname()) {
          // Same process already holds the lock — reentrant call, allow through
          return;
        }
      } catch {
        // Can't read lock — fall through to stale check
      }

      // Lock file exists — check if stale
      if (isLockStale(lockPath)) breakStaleLock(lockPath);

      // Check timeout
      if (Date.now() >= deadline) {
        let diagnostics = "";
        try {
          const raw = fs.readFileSync(lockPath, "utf-8");
          diagnostics = ` Lock held by: ${raw}`;
        } catch {
          diagnostics = " (lock file unreadable)";
        }
        throw new Error(
          `[file-lock] Timeout after ${timeoutMs}ms waiting for lock ${lockPath}.${diagnostics}`
        );
      }

      sleepSync(retryMs);
    }
  }
}

/**
 * Release an advisory file lock synchronously.
 * Ignores ENOENT (lock already released).
 */
export function releaseLockSync(lockPath: string): void {
  try {
    // GIT-136: a lock left behind holds every other process off for 30 s.
    retryWhileBusySync(() => fs.unlinkSync(lockPath));
  } catch (err: unknown) {
    const error = err as NodeJS.ErrnoException;
    if (error.code !== "ENOENT") {
      console.warn(`[file-lock] Failed to release lock ${lockPath}: ${error.message}`);
    }
  }
}

/**
 * Execute a function while holding an advisory file lock.
 * Guarantees lock release even if fn throws.
 */
export function withLockSync<T>(lockPath: string, fn: () => T): T {
  acquireLockSync(lockPath);
  try {
    return fn();
  } finally {
    releaseLockSync(lockPath);
  }
}
