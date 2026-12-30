/**
 * resolve_thread Tool
 *
 * Mark an open thread as resolved. Supports resolution by:
 * - thread_id: exact match (preferred)
 * - text_match: case-insensitive substring match (fallback)
 *
 * Updates Supabase (source of truth) + local file (cache).
 * Falls back to local-only if Supabase is unavailable or thread
 * doesn't exist in Supabase.
 *
 * Performance target: <500ms (Supabase update + file write)
 */

import { randomUUID as uuidv4 } from "crypto";
import { getTableName } from "../services/tier.js";
import { getThreads, getCurrentSession, getProject } from "../services/session-state.js";
import {
  resolveThread as resolveThreadInList,
  findThreadById,
  findThreadByText,
  loadThreadsFile,
  saveThreadsFile,
} from "../services/thread-manager.js";
import {
  resolveThreadInSupabase,
  getThreadFromSupabaseById,
  listThreadsFromSupabase,
} from "../services/thread-supabase.js";
import { resolveThreadScope } from "../services/thread-scope.js";
import { getThreadOwnership } from "../services/thread-supabase.js";
import type { ThreadOwnership } from "../services/thread-supabase.js";

/** Short form for log/response readability; "unknown" when unrecorded. */
function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : "unknown";
}
import { writeTriplesForThreadResolution } from "../services/triple-writer.js";
import { getEffectTracker } from "../services/effect-tracker.js";
import { getAgentIdentity } from "../services/agent-detection.js";
import {
  Timer,
  recordMetrics,
  buildPerformanceData,
} from "../services/metrics.js";
import { wrapDisplay } from "../services/display-protocol.js";
import { writeResult, notStored } from "../services/write-result.js";
import { hasSupabase } from "../services/tier.js";
import { formatThreadForDisplay } from "../services/timezone.js";
import type { ResolveThreadParams, ResolveThreadResult, ThreadObject } from "../types/index.js";

export async function resolveThread(
  params: ResolveThreadParams
): Promise<ResolveThreadResult> {
  const timer = new Timer();
  const metricsId = uuidv4();

  // Validate: need at least one of thread_id or text_match
  if (!params.thread_id && !params.text_match) {
    const latencyMs = timer.stop();
    return {
      ...notStored(),
      error: "Either thread_id or text_match is required",
      performance: buildPerformanceData("resolve_thread", latencyMs, 0),
      display: wrapDisplay(`Either thread_id or text_match is required`),
    };
  }

  // Load threads from session state, fall back to file
  let threads = getThreads();
  let fromFile = false;
  if (threads.length === 0) {
    threads = loadThreadsFile();
    fromFile = true;
  }

  const session = getCurrentSession();
  const sessionId = session?.sessionId;

  // Support positional #N references (e.g. "#3" resolves the 3rd thread in sorted order)
  let effectiveThreadId = params.thread_id;
  let effectiveTextMatch = params.text_match;
  const posMatch = (params.thread_id || params.text_match || "").match(/^#(\d+)$/);
  if (posMatch) {
    const pos = parseInt(posMatch[1], 10);
    const openThreads = threads
      .filter(t => t.status === "open")
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (pos < 1 || pos > openThreads.length) {
      const latencyMs = timer.stop();
      return {
        ...notStored(),
        error: `Thread #${pos} out of range (${openThreads.length} open threads)`,
        performance: buildPerformanceData("resolve_thread", latencyMs, 0),
        display: wrapDisplay(`Thread #${pos} out of range (${openThreads.length} open threads)`),
      };
    }
    effectiveThreadId = openThreads[pos - 1].id;
    effectiveTextMatch = undefined;
  }

  // Resolve the thread locally (in-memory / file)
  let resolved = resolveThreadInList(threads, {
    threadId: effectiveThreadId,
    textMatch: effectiveTextMatch,
    sessionId,
    resolutionNote: params.resolution_note,
  });

  // GIT-46: cross-session fallback. list_threads reads the Supabase
  // source-of-truth, but the local match above only sees threads this session
  // created/cached — so a thread created by another session is visible in
  // list_threads yet "not found" here. Before failing, hydrate the thread from
  // Supabase, splice it into the working set, and retry. The downstream flow
  // (local cache write + Supabase resolve + metrics/triples) then proceeds
  // unchanged, syncing the previously-diverged local cache back to the SOT.
  // GIT-69 item 4 v1 (R9c): resolve is project-scoped, not own-session-scoped.
  // Resolve is an explicit, human-directed act on a NAMED thread — the caller
  // states a specific target — whereas dedup is automatic and silent over a
  // candidate set. R1's own-session caution therefore does not transfer here.
  // Cross-PROJECT resolve stays refused, and the widened power is paid for with
  // an audit trail: any resolve of a thread this session does not own names the
  // owning session.
  const scope = resolveThreadScope();
  let ownership: ThreadOwnership | null = null;

  if (!resolved) {
    // Ownership is checked BEFORE hydrating by ID: getThreadFromSupabaseById
    // filters on thread_id alone with no project filter, so hydrating first
    // would resolve across projects — condition (1) violated silently.
    ownership = effectiveThreadId
      ? await getThreadOwnership(effectiveThreadId)
      : null;

    const crossProject = ownership !== null && ownership.project !== scope.project;

    if (!crossProject) {
      const hydrated = await hydrateThreadFromSupabase(effectiveThreadId, effectiveTextMatch);
      if (hydrated) {
        if (!findThreadById(threads, hydrated.id)) {
          threads.push(hydrated);
        }
        resolved = resolveThreadInList(threads, {
          threadId: hydrated.id,
          sessionId,
          resolutionNote: params.resolution_note,
        });
      }
    }
  }

  if (!resolved) {
    const latencyMs = timer.stop();
    const searchKey = params.thread_id || params.text_match;

    // R9c(3): a miss returns ownership information where it exists, rather
    // than a bare not-found. "Not found" for a thread that demonstrably exists
    // in another project is the same lie as a success for a write that didn't
    // land — it reports absence when the truth is refusal.
    const message = ownership
      ? ownership.project !== scope.project
        ? `Refused: thread ${ownership.thread_id} belongs to project "${ownership.project}", not "${scope.project}". Cross-project resolve is not permitted.`
        : `Thread not found in scope: "${searchKey}" (exists in project "${ownership.project}", owned by session ${shortId(ownership.source_session)}, status ${ownership.status})`
      : `Thread not found: "${searchKey}"`;

    return {
      ...notStored(),
      error: message,
      performance: buildPerformanceData("resolve_thread", latencyMs, 0),
      display: wrapDisplay(message),
    };
  }

  // Duplicate cascade: if resolution_note says "duplicate of t-XXXX",
  // also resolve the referenced original thread
  const alsoResolved: typeof resolved[] = [];
  if (params.resolution_note) {
    const dupMatch = params.resolution_note.match(/\bduplicate of (t-[a-zA-Z0-9_-]+)\b/i);
    if (dupMatch) {
      const referencedId = dupMatch[1];
      const original = findThreadById(threads, referencedId);
      if (original && original.status === "open") {
        const cascaded = resolveThreadInList(threads, {
          threadId: referencedId,
          sessionId,
          resolutionNote: `Auto-resolved: ${resolved.id} was resolved as duplicate of this thread`,
        });
        if (cascaded) {
          alsoResolved.push(cascaded);
        }
      }
    }
  }

  // Persist to local file (cache)
  saveThreadsFile(threads);

  // Update Supabase (source of truth). GIT-101: the outcome is the result —
  // it used to be computed, logged to metrics and then dropped, so a resolve
  // the durable store never saw still answered success: true.
  let supabaseSynced = false;
  const supabaseSuccess = await resolveThreadInSupabase(resolved.id, {
    resolvedAt: resolved.resolved_at,
    resolutionNote: resolved.resolution_note,
    resolvedBySession: resolved.resolved_by_session || sessionId,
  });
  if (supabaseSuccess) {
    supabaseSynced = true;
  }

  // Sync cascaded resolutions to Supabase too
  for (const cascaded of alsoResolved) {
    await resolveThreadInSupabase(cascaded.id, {
      resolvedAt: cascaded.resolved_at,
      resolutionNote: cascaded.resolution_note,
      resolvedBySession: cascaded.resolved_by_session || sessionId,
    }).catch(() => {});
  }

  const latencyMs = timer.stop();
  const perfData = buildPerformanceData("resolve_thread", latencyMs, 1 + alsoResolved.length);

  recordMetrics({
    id: metricsId,
    tool_name: "resolve_thread",
    query_text: `resolve:${params.thread_id || "text:" + params.text_match}`,
    tables_searched: supabaseSynced ? [getTableName("threads")] : [],
    latency_ms: latencyMs,
    result_count: 1 + alsoResolved.length,
    phase_tag: "ad_hoc",
    metadata: {
      thread_id: resolved.id,
      resolution_note: params.resolution_note,
      supabase_synced: supabaseSynced,
      cascade_resolved: alsoResolved.map(t => t.id),
    },
  }).catch(() => {});

  // Phase 4: Knowledge graph triples (fire-and-forget)
  getEffectTracker().track("triple_write", "thread_resolution", () =>
    writeTriplesForThreadResolution({
      thread_id: resolved.id,
      text: resolved.text,
      resolution_note: params.resolution_note,
      session_id: sessionId,
      project: "default",
      agent: getAgentIdentity(),
    })
  );

  // Triples for cascaded resolutions
  for (const cascaded of alsoResolved) {
    getEffectTracker().track("triple_write", "thread_resolution_cascade", () =>
      writeTriplesForThreadResolution({
        thread_id: cascaded.id,
        text: cascaded.text,
        resolution_note: cascaded.resolution_note,
        session_id: sessionId,
        project: "default",
        agent: getAgentIdentity(),
      })
    );
  }

  let resolveMsg = `Thread resolved: "${resolved.text?.slice(0, 60) || resolved.id}"`;

  // R9c(2): the audit trail is the price of the widened power. Resolving a
  // thread this session did not create is now permitted inside the project, so
  // every such resolve states who owned it and who closed it. A silent
  // cross-session write is the thing the project-wide scope would otherwise
  // have bought us.
  const owner = resolved.source_session ?? ownership?.source_session ?? null;
  if (owner && sessionId && owner !== sessionId) {
    resolveMsg += `\nCross-session resolve: ${resolved.id} owned by session ${shortId(owner)}, resolved by session ${shortId(sessionId)} (project ${scope.project})`;
    console.error(
      `[resolve_thread] Cross-session resolve: ${resolved.id} owned by ${owner}, resolved by ${sessionId} in project ${scope.project}`
    );
  }

  if (alsoResolved.length > 0) resolveMsg += `\nAlso resolved: ${alsoResolved.map(t => t.id).join(", ")}`;

  // The local file was written above either way; on pro that alone is not a success.
  const outcome = writeResult(supabaseSynced, true);
  if (hasSupabase() && !outcome.durable) {
    resolveMsg =
      `RESOLVED LOCALLY ONLY — not durable (stored_in: local_only, durable: false).\n` +
      `${resolveMsg}\n` +
      `The durable store did not accept this resolve, so other sessions still see ${resolved.id} as open. ` +
      `Retry when the store is reachable.`;
  }

  return {
    ...outcome,
    resolved_thread: formatThreadForDisplay(resolved),
    ...(alsoResolved.length > 0 && {
      also_resolved: alsoResolved.map(formatThreadForDisplay),
    }),
    performance: perfData,
    display: wrapDisplay(resolveMsg),
  };
}

/**
 * GIT-46: fetch a thread from the Supabase source-of-truth when it isn't in
 * the local/session cache (e.g. created by another session).
 *
 * - By thread_id: direct, project-agnostic lookup (thread_id is globally unique).
 * - By text_match: scan the project's open threads and substring-match, mirroring
 *   the local findThreadByText behavior.
 *
 * Returns null when Supabase is unavailable or no thread matches — callers then
 * fall through to the normal "Thread not found" path.
 */
async function hydrateThreadFromSupabase(
  threadId?: string,
  textMatch?: string
): Promise<ThreadObject | null> {
  if (threadId) {
    return await getThreadFromSupabaseById(threadId);
  }
  if (textMatch) {
    // GIT-69: same scope resolver as list_threads, so a thread the user can
    // see is a thread they can resolve by text.
    const scope = resolveThreadScope();
    const openThreads = await listThreadsFromSupabase(scope, { statusFilter: "open" });
    if (openThreads) {
      return findThreadByText(openThreads, textMatch);
    }
  }
  return null;
}
