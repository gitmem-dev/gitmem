/**
 * GIT-103: which open session a tool call belongs to.
 *
 * The desktop app and Cursor run one gitmem server for several chats. The
 * server used to take every call as coming from the chat that started a session
 * last, so one chat's recalls and threads landed in another's session.
 *
 *   1. The call names its session (gitmem_session_id): that one.
 *   2. It names none, and the open sessions belong to one chat: the latest.
 *   3. It names none, and they belong to several: a tool that acts on the
 *      session is refused with the list. Guessing is what went wrong before.
 */

import { listServedSessions } from "./active-sessions.js";
import { servesOneChat } from "./process-identity.js";
import { resolveCallerSessionId } from "./scar-ownership.js";
import { findOpenSession, isKnownSessionId, latestSessionId, readSessionElsewhere } from "./session-state.js";
import type { SessionContext } from "./session-state.js";
import { resolveToolName } from "../schemas/registry.js";

/** Tools that read or write the caller's session. */
const SESSION_TOOLS = new Set([
  "recall", "confirm_scars", "reflect_scars",
  "create_learning", "create_decision",
  "create_thread", "resolve_thread",
  "absorb_observations", "session_refresh",
  "record_scar_usage", "record_scar_usage_batch",
]);

/** Tools that take the id, and are answered without it: they change nothing in the session. */
const SESSION_READERS = new Set(["list_threads"]);

/** GIT-143: these stamp what they record with the caller's id, and so work for a session another server holds. */
const STAMPING_TOOLS = new Set(["recall", "confirm_scars"]);

/** These need only the session's id and project, which is on disk whichever server holds it. */
const FILING_TOOLS = new Set([
  "create_learning", "create_decision", "create_thread", "resolve_thread", "list_threads",
  "record_scar_usage", "record_scar_usage_batch",
]);

export function takesSessionId(tool: string): boolean {
  const name = resolveToolName(tool);
  return SESSION_TOOLS.has(name) || SESSION_READERS.has(name) || name === "session_close";
}

export type CallSession =
  | { ok: true; session: SessionContext | null | undefined }
  | { ok: false; error: string };

export function sessionForCall(tool: string, args: Record<string, unknown>): CallSession {
  if (!takesSessionId(tool)) return { ok: true, session: undefined };
  const name = resolveToolName(tool);
  const caller = resolveCallerSessionId(args);
  // recall, confirm_scars and session_close word this refusal themselves.
  if (!caller.ok) {
    return STAMPING_TOOLS.has(name) || name === "session_close"
      ? { ok: true, session: undefined }
      : { ok: false, error: `${caller.error} Nothing was done.` };
  }

  if (caller.id) {
    const session = findOpenSession(caller.id);
    if (session) return { ok: true, session };
    if (FILING_TOOLS.has(name)) return { ok: true, session: readSessionElsewhere(caller.id) };
    const elsewhere = STAMPING_TOOLS.has(name) && isKnownSessionId(caller.id);
    return { ok: true, session: elsewhere ? undefined : null };
  }

  if (!SESSION_TOOLS.has(name) || servesOneChat()) return { ok: true, session: undefined };

  let open = listServedSessions();
  const inProject = open.filter((s) => s.project === args.project);
  if (inProject.length > 0) open = inProject;
  if (new Set(open.map((s) => s.chat_id)).size > 1) {
    return {
      ok: false,
      error:
        "This gitmem server has sessions open for more than one chat, and the call does not say which it comes from. " +
        "Nothing was done. Call it again with gitmem_session_id set to your own session: " +
        open.map((s) => `${s.session_id} (${s.project}, started ${s.started_at})`).join("; ") +
        ". If none of these is yours, call session_start first.",
    };
  }
  if (open.length === 0 || open.some((s) => s.session_id === latestSessionId())) return { ok: true, session: undefined };
  return { ok: true, session: findOpenSession(open[0].session_id) ?? undefined };
}
