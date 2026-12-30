/**
 * File operations that Windows refuses for a moment (GIT-136).
 *
 * On Windows a file cannot be replaced or deleted while another process has it
 * open: another gitmem server, a hook reading session.json, a virus scanner.
 * Node reports EPERM, EACCES or EBUSY and the same call works a few
 * milliseconds later. POSIX allows both, so there those codes mean a real
 * permission problem and nothing is retried.
 */

import * as fs from "fs";

const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Waits between attempts, about 0.6 s in all. */
const RETRY_DELAYS_MS = [10, 20, 40, 80, 150, 300];

/** True for an error that on Windows usually means "in use by another process". */
export function isWindowsBusyError(error: unknown): boolean {
  return process.platform === "win32" && BUSY_CODES.has((error as NodeJS.ErrnoException)?.code ?? "");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run `fn`, again after a short wait while Windows says the file is in use. */
export function retryWhileBusySync<T>(fn: () => T): T {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return fn();
    } catch (error) {
      if (!isWindowsBusyError(error)) throw error;
      sleepSync(delay);
    }
  }
  return fn();
}

/** Rename a finished temp file over `dest`. When that fails, the temp file is removed and the error thrown. */
export function replaceFileSync(tmp: string, dest: string): void {
  try {
    retryWhileBusySync(() => fs.renameSync(tmp, dest));
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best effort: the rename error is the one to report.
    }
    throw error;
  }
}
