/**
 * GitMem MCP Server
 *
 * Registers all tools and handles MCP protocol communication.
 * Tool definitions are in ./tools/definitions.ts
 */

import { createRequire } from "module";
import { configuredProject, resolveProject } from "./services/project.js";
const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { sessionStart, sessionRefresh } from "./tools/session-start.js";
import type { SessionRefreshParams } from "./tools/session-start.js";
import { sessionClose } from "./tools/session-close.js";
import { createLearning } from "./tools/create-learning.js";
import { createDecision } from "./tools/create-decision.js";
import { recordScarUsage } from "./tools/record-scar-usage.js";
import { recordScarUsageBatch } from "./tools/record-scar-usage-batch.js";
import { recall } from "./tools/recall.js";
import { confirmScars } from "./tools/confirm-scars.js";
import { reflectScars } from "./tools/reflect-scars.js";
import { saveTranscript } from "./tools/save-transcript.js";
import { getTranscript } from "./tools/get-transcript.js";
import { searchTranscripts } from "./tools/search-transcripts.js";
import type { SearchTranscriptsParams } from "./tools/search-transcripts.js";
import { search } from "./tools/search.js";
import { log } from "./tools/log.js";
import { analyze } from "./tools/analyze.js";
import type { AnalyzeParams } from "./tools/analyze.js";
import { graphTraverse } from "./tools/graph-traverse.js";
import type { GraphTraverseParams } from "./tools/graph-traverse.js";
import { prepareContext } from "./tools/prepare-context.js";
import type { PrepareContextParams } from "./tools/prepare-context.js";
import { absorbObservations } from "./tools/absorb-observations.js";
import { listThreads } from "./tools/list-threads.js";
import { resolveThread } from "./tools/resolve-thread.js";
import { createThread } from "./tools/create-thread.js";
import type { CreateThreadParams } from "./tools/create-thread.js";
import { promoteSuggestion } from "./tools/promote-suggestion.js";
import type { PromoteSuggestionParams } from "./tools/promote-suggestion.js";
import { dismissSuggestion } from "./tools/dismiss-suggestion.js";
import type { DismissSuggestionParams } from "./tools/dismiss-suggestion.js";
import { cleanupThreads } from "./tools/cleanup-threads.js";
import type { CleanupThreadsParams } from "./tools/cleanup-threads.js";
import { archiveLearning } from "./tools/archive-learning.js";
import type { ArchiveLearningParams } from "./tools/archive-learning.js";
import { retireRecord, reopenRecord } from "./tools/retire-record.js";
import type { RetireRecordParams, ReopenRecordParams } from "./schemas/retire-record.js";
import { listDecisions } from "./tools/list-decisions.js";
import { compactionSuggestions } from "./tools/compaction-suggestions.js";
import type { ListDecisionsParams } from "./schemas/list-decisions.js";
import type { CompactionSuggestionsParams } from "./schemas/compaction-suggestions.js";
import { contributeFeedback } from "./tools/contribute-feedback.js";
import type { ContributeFeedbackParams } from "./schemas/contribute-feedback.js";
import { indexDocs } from "./tools/index-docs.js";
import type { IndexDocsParams } from "./tools/index-docs.js";
import { searchDocsHandler } from "./tools/search-docs.js";
import type { SearchDocsParams } from "./tools/search-docs.js";
import type { AbsorbObservationsParams, ListThreadsParams, ResolveThreadParams } from "./types/index.js";
import {
  getCacheStatus,
  checkCacheHealth,
  flushCache,
  startBackgroundInit,
  tightenCredentialFiles,
} from "./services/startup.js";
import { checkWritePathWithTimeout, getLastWritePathVerdict, formatWritePathLine } from "./services/write-health.js";
import { getEffectTracker } from "./services/effect-tracker.js";
import { brand, displayFooter, quietDescription } from "./services/display-protocol.js";
import { checkEnforcement } from "./services/enforcement.js";
import {
  getTier,
  setTier,
  hasSupabase,
  hasCacheManagement,
  hasBatchOperations,
  hasTranscripts,
} from "./services/tier.js";
import { getLicenseKey, unusableSecretFiles, validateLicense } from "./services/license.js";
import { formatEmbeddingLine, getEmbeddingState } from "./services/embedding.js";
import { getInstallId } from "./services/gitmem-dir.js";
import { getRegisteredTools } from "./tools/definitions.js";
import { validateToolArgs } from "./schemas/registry.js";
import type { Project } from "./types/index.js";

import type {
  SessionStartParams,
  SessionCloseParams,
  CreateLearningParams,
  CreateDecisionParams,
  RecordScarUsageParams,
  RecordScarUsageBatchParams,
  SaveTranscriptParams,
  GetTranscriptParams,
  ConfirmScarsParams,
  ReflectScarsParams,
} from "./types/index.js";
import type { RecallParams } from "./tools/recall.js";
import type { SearchParams } from "./tools/search.js";
import type { LogParams } from "./tools/log.js";
import { setClientInfo } from "./services/process-identity.js";
import { sessionForCall } from "./services/call-session.js";
import { runWithSession } from "./services/session-state.js";

/**
 * Create and configure the MCP server
 */
export function createServer(): Server {
  const server = new Server(
    {
      name: "gitmem-mcp",
      version: pkg.version,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // GIT-128: name the client in the writer identity stamped on session entries.
  server.oninitialized = () => setClientInfo(server.getClientVersion());

  // Register list tools handler (tier-gated)
  const registeredTools = getRegisteredTools();
  const registeredToolNames = new Set(registeredTools.map(t => t.name));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: registeredTools.map((t) => ({ ...t, description: quietDescription(t.description) })),
  }));

  // Register call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const toolArgs = (args || {}) as Record<string, unknown>;

    // Guard: reject calls to tools not available in current tier
    if (!registeredToolNames.has(name)) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: `Unknown tool: ${name}. Available tools depend on your GitMem tier (current: ${getTier()}).` }),
          },
        ],
        isError: true,
      };
    }

    // Validate tool arguments against registered Zod schemas
    const validationError = validateToolArgs(name, toolArgs);
    if (validationError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: validationError }),
          },
        ],
        isError: true,
      };
    }

    // GIT-103: settle which session the call belongs to before anything reads it.
    const call = sessionForCall(name, toolArgs);
    if (!call.ok) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: call.error }) }],
        isError: true,
      };
    }
    return runWithSession(call.session, () => callTool(name, toolArgs));
  });

  const callTool = async (name: string, toolArgs: Record<string, unknown>) => {
    // Server-side enforcement: advisory warnings for protocol violations
    const enforcement = checkEnforcement(name);

    try {
      let result: unknown;

      switch (name) {
        case "recall":
        case "gitmem-r":
          result = await recall(toolArgs as unknown as RecallParams);
          break;
        case "confirm_scars":
        case "gitmem-cs":
        case "gm-confirm":
          result = await confirmScars(toolArgs as unknown as ConfirmScarsParams);
          break;
        case "reflect_scars":
        case "gitmem-rf":
        case "gm-reflect":
          result = await reflectScars(toolArgs as unknown as ReflectScarsParams);
          break;
        case "session_start":
        case "gitmem-ss":
        case "gm-open":
          result = await sessionStart(toolArgs as unknown as SessionStartParams);
          break;
        case "session_refresh":
        case "gitmem-sr":
        case "gm-refresh":
          result = await sessionRefresh(toolArgs as unknown as SessionRefreshParams);
          break;
        case "session_close":
        case "gitmem-sc":
        case "gm-close":
          result = await sessionClose(toolArgs as unknown as SessionCloseParams);
          break;
        case "create_learning":
        case "gitmem-cl":
        case "gm-scar":
          result = await createLearning(toolArgs as unknown as CreateLearningParams);
          break;
        case "create_decision":
        case "gitmem-cd":
          result = await createDecision(toolArgs as unknown as CreateDecisionParams);
          break;
        case "record_scar_usage":
        case "gitmem-rs":
          result = await recordScarUsage(toolArgs as unknown as RecordScarUsageParams);
          break;
        case "record_scar_usage_batch":
        case "gitmem-rsb":
          result = await recordScarUsageBatch(toolArgs as unknown as RecordScarUsageBatchParams);
          break;
        case "save_transcript":
        case "gitmem-st":
          result = await saveTranscript(toolArgs as unknown as SaveTranscriptParams);
          break;
        case "get_transcript":
        case "gitmem-gt":
          result = await getTranscript(toolArgs as unknown as GetTranscriptParams);
          break;
        case "search_transcripts":
        case "gitmem-stx":
        case "gm-stx":
          result = await searchTranscripts(toolArgs as unknown as SearchTranscriptsParams);
          break;
        case "search":
        case "gitmem-search":
        case "gm-search":
          result = await search(toolArgs as unknown as SearchParams);
          break;
        case "log":
        case "gitmem-log":
        case "gm-log":
          result = await log(toolArgs as unknown as LogParams);
          break;
        case "analyze":
        case "gitmem-analyze":
        case "gm-analyze":
          result = await analyze(toolArgs as unknown as AnalyzeParams);
          break;
        case "prepare_context":
        case "gitmem-pc":
        case "gm-pc":
          result = await prepareContext(toolArgs as unknown as PrepareContextParams);
          break;
        case "absorb_observations":
        case "gitmem-ao":
        case "gm-absorb":
          result = await absorbObservations(toolArgs as unknown as AbsorbObservationsParams);
          break;
        case "list_threads":
        case "gitmem-lt":
        case "gm-threads":
          result = await listThreads(toolArgs as unknown as ListThreadsParams);
          break;
        case "resolve_thread":
        case "gitmem-rt":
        case "gm-resolve":
          result = await resolveThread(toolArgs as unknown as ResolveThreadParams);
          break;
        case "create_thread":
        case "gitmem-ct":
        case "gm-thread-new":
          result = await createThread(toolArgs as unknown as CreateThreadParams);
          break;
        case "promote_suggestion":
        case "gitmem-ps":
        case "gm-promote":
          result = await promoteSuggestion(toolArgs as unknown as PromoteSuggestionParams);
          break;
        case "dismiss_suggestion":
        case "gitmem-ds":
        case "gm-dismiss":
          result = await dismissSuggestion(toolArgs as unknown as DismissSuggestionParams);
          break;
        case "cleanup_threads":
        case "gitmem-cleanup":
        case "gm-cleanup":
          result = await cleanupThreads(toolArgs as unknown as CleanupThreadsParams);
          break;
        case "archive_learning":
        case "gitmem-al":
        case "gm-archive":
          result = await archiveLearning(toolArgs as unknown as ArchiveLearningParams);
          break;
        case "retire_record":
          result = await retireRecord(toolArgs as unknown as RetireRecordParams);
          break;
        case "reopen_record":
          result = await reopenRecord(toolArgs as unknown as ReopenRecordParams);
          break;
        case "list_decisions":
          result = await listDecisions(toolArgs as unknown as ListDecisionsParams);
          break;
        case "compaction_suggestions":
          result = await compactionSuggestions(toolArgs as unknown as CompactionSuggestionsParams);
          break;
        case "contribute_feedback":
        case "gitmem-fb":
        case "gm-feedback":
          result = await contributeFeedback(toolArgs as unknown as ContributeFeedbackParams);
          break;
        case "gitmem-help": {
          const tier = getTier();
          const commands = [
            { alias: "gitmem-r", full: "recall", description: "Check scars before taking action" },
            { alias: "gitmem-cs", full: "confirm_scars", description: "Confirm recalled scars (APPLYING/N_A/REFUTED)" },
            { alias: "gitmem-rf", full: "reflect_scars", description: "End-of-session scar reflection (OBEYED/REFUTED)" },
            { alias: "gitmem-ss", full: "session_start", description: "Initialize session with context" },
            { alias: "gitmem-sr", full: "session_refresh", description: "Refresh context for active session" },
            { alias: "gitmem-sc", full: "session_close", description: "Close session with compliance validation" },
            { alias: "gitmem-cl", full: "create_learning", description: "Create scar/win/pattern entry" },
            { alias: "gitmem-cd", full: "create_decision", description: "Log architectural/operational decision" },
            { alias: "gitmem-rs", full: "record_scar_usage", description: "Track scar application" },
            { alias: "gitmem-search", full: "search", description: "Search institutional memory (exploration)" },
            { alias: "gitmem-log", full: "log", description: "List recent learnings chronologically" },
            { alias: "gitmem-analyze", full: "analyze", description: "Session analytics and insights" },
            { alias: "gitmem-pc", full: "prepare_context", description: "Generate memory payload for sub-agents" },
            { alias: "gitmem-ao", full: "absorb_observations", description: "Capture sub-agent/teammate observations" },
            { alias: "gitmem-lt", full: "list_threads", description: "List open threads across sessions" },
            { alias: "gitmem-rt", full: "resolve_thread", description: "Mark a thread as resolved" },
            { alias: "gitmem-ps", full: "promote_suggestion", description: "Promote a suggested thread to open thread" },
            { alias: "gitmem-ds", full: "dismiss_suggestion", description: "Dismiss a suggested thread" },
            { alias: "gitmem-cleanup", full: "cleanup_threads", description: "Triage threads by lifecycle health" },
            { alias: "gitmem-health", full: "health", description: "Show write health for fire-and-forget operations" },
            { alias: "gitmem-al", full: "archive_learning", description: "Archive a scar/win/pattern (is_active=false)" },
            { alias: "retire_record", full: "retire_record", description: "Retire a learning or decision (replaced or resolved)" },
            { alias: "reopen_record", full: "reopen_record", description: "Bring a retired learning or decision back" },
            { alias: "list_decisions", full: "list_decisions", description: "Read decisions by project, date, text or ID" },
            { alias: "compaction_suggestions", full: "compaction_suggestions", description: "Suggest duplicates and out-of-date records to retire (changes nothing)" },
            { alias: "gitmem-graph", full: "graph_traverse", description: "Traverse knowledge graph over institutional memory" },
            { alias: "gitmem-fb", full: "contribute_feedback", description: "Submit feedback about gitmem (10/session limit)" },
            { alias: "gitmem-idx", full: "index_docs", description: "Index markdown docs for semantic search" },
            { alias: "gitmem-sd", full: "search_docs", description: "Search indexed repository docs" },
          ];
          if (hasBatchOperations()) {
            commands.push({ alias: "gitmem-rsb", full: "record_scar_usage_batch", description: "Track multiple scars (batch)" });
          }
          if (hasTranscripts()) {
            commands.push(
              { alias: "gitmem-st", full: "save_transcript", description: "Save session transcript to storage" },
              { alias: "gitmem-gt", full: "get_transcript", description: "Retrieve session transcript" },
              { alias: "gitmem-stx", full: "search_transcripts", description: "Semantic search over transcript chunks" },
            );
          }
          if (hasCacheManagement()) {
            commands.push(
              { alias: "gitmem-cache-status", full: "cache_status", description: "Show cache status" },
              { alias: "gitmem-cache-health", full: "cache_health", description: "Compare local vs remote" },
              { alias: "gitmem-cache-flush", full: "cache_flush", description: "Force reload from Supabase" },
            );
          }

          // Filter to only show commands whose canonical tool is actually registered
          const visibleCommands = commands.filter(c => registeredToolNames.has(c.full));

          // Build command table for display
          const cmdLines = visibleCommands.map(c => `  ${c.alias.padEnd(22)} ${c.description}`).join("\n");

          const display = [
            `${brand()} v${pkg.version} · ${tier} · ${registeredTools.length} tools · ${hasSupabase() ? "supabase" : "local (.gitmem/)"}`,
            "      Memory that compounds.",
            "",
            cmdLines,
            "",
            "**For detailed documentation and help, visit https://gitmem.ai/docs**",
            ...displayFooter(),
          ].join("\n");

          result = {
            version: pkg.version,
            tier,
            tools_registered: registeredTools.length,
            storage: hasSupabase() ? "supabase" : "local (.gitmem/)",
            commands: visibleCommands,
            display,
          };
          break;
        }

        // Effect Tracker health report
        case "health":
        case "gitmem-health":
        case "gm-health": {
          const failureLimit = typeof toolArgs.failure_limit === "number" ? toolArgs.failure_limit : 10;
          const tracker = getEffectTracker();
          const report = tracker.getHealthReport(failureLimit);
          const summary = tracker.formatSummary();
          // GIT-102: the startup write-path verdict, including "timed out,
          // durability UNVERIFIED" — previously visible only on stderr, if at all.
          const writePath = getLastWritePathVerdict();
          const embedding = getEmbeddingState();
          const secretFiles = unusableSecretFiles();
          const lines = [formatWritePathLine(writePath), formatEmbeddingLine(embedding)];
          if (secretFiles.length > 0) {
            lines.push(`Secret files: ${secretFiles.join(", ")} not usable (NOT OK). The server log says why; fix and restart`);
          }
          result = {
            ...report,
            write_path: writePath,
            embedding,
            unusable_secret_files: secretFiles,
            text: `${lines.join("\n")}\n\n${summary || "No tracked effects this session."}`,
          };
          break;
        }

        // Knowledge graph traversal (Phase 3)
        case "graph_traverse":
        case "gitmem-graph":
        case "gm-graph":
          result = await graphTraverse(toolArgs as unknown as GraphTraverseParams);
          break;

        // Cache management tools
        case "gitmem-cache-status":
        case "gm-cache-s":
          result = getCacheStatus(resolveProject(toolArgs.project as Project));
          break;

        case "gitmem-cache-health":
        case "gm-cache-h":
          result = await checkCacheHealth(resolveProject(toolArgs.project as Project));
          break;

        case "gitmem-cache-flush":
        case "gm-cache-f":
          result = await flushCache(resolveProject(toolArgs.project as Project));
          break;

        // Doc indexing and search
        case "index_docs":
        case "gitmem-idx":
          result = await indexDocs(toolArgs as unknown as IndexDocsParams);
          break;
        case "search_docs":
        case "gitmem-sd":
          result = await searchDocsHandler(toolArgs as unknown as SearchDocsParams);
          break;
        default:
          throw new Error(`Unknown tool: ${name}`);
      }

      // Build the response text.
      // When a `display` field exists, use it directly as the response.
      // The display should contain everything both the user and LLM need —
      // formatted output for readability, plus any key IDs/refs inline.
      // No separate machine-data blob: it bloats the response and causes
      // CLI auto-collapse ("+N lines"), hurting the user experience.
      let responseText: string;

      if (result && typeof result === "object" && "display" in result && typeof result.display === "string") {
        responseText = (result as Record<string, unknown>).display as string;
      } else if (result && typeof result === "object" && "text" in result && typeof result.text === "string") {
        responseText = (result as { text: string }).text;
      } else {
        responseText = JSON.stringify(result, null, 2);
      }

      // Prepend enforcement warning if present (advisory, non-blocking)
      if (enforcement.warning) {
        responseText = enforcement.warning + "\n\n" + responseText;
      }

      return {
        content: [
          {
            type: "text" as const,
            text: responseText,
          },
        ],
      };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      // Redact internal details: file paths, SQL errors, stack traces
      const safeMessage = rawMessage
        .replace(/\/[^\s:]+/g, "[path]")           // redact file paths
        .replace(/\b\d{5}\b/g, "[code]")            // redact PG error codes
        .replace(/at\s+\S+\s+\(.+\)/g, "")          // strip stack frames
        .slice(0, 200);                              // cap length
      console.error(`[server] Tool error:`, safeMessage);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: safeMessage }),
          },
        ],
        isError: true,
      };
    }
  };

  return server;
}

/** Time for work under way to finish once the client has gone. */
const CLIENT_GONE_GRACE_MS = 30_000;

/**
 * Do not outlive the client (GitHub issue 65). With stdin closed nothing should
 * keep the process alive but work under way, such as a save, and Node exits when
 * that is done. The timer is for work that never finishes; being unref'd, it
 * does not hold up a normal exit.
 */
function exitWhenClientIsGone(): void {
  process.stdin.once("close", () => {
    setTimeout(() => process.exit(0), CLIENT_GONE_GRACE_MS).unref();
  });
}

/**
 * Run the server with stdio transport
 *
 * Initializes local vector search in background for fast startup.
 * Uses direct Supabase queries to get embeddings for local cache.
 *
 * Server starts immediately; cache loads in background.
 * First few queries may use Supabase fallback until cache is ready.
 */
export async function runServer(): Promise<void> {
  tightenCredentialFiles();
  const tier = getTier();

  // Start server immediately (don't block on cache loading or license validation)
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  exitWhenClientIsGone();

  const toolCount = getRegisteredTools().length;
  const storage = hasSupabase() ? "supabase" : "local";
  console.error(`[gitmem] Tier: ${tier} | Storage: ${storage} | Tools: ${toolCount}`);

  // Async license validation (non-blocking)
  const apiKey = getLicenseKey();
  if (apiKey) {
    const installId = getInstallId() || "unknown";
    validateLicense(apiKey, installId).then((result) => {
      if (!result.valid) {
        console.error(`[gitmem:license] Validation failed: ${result.message}`);
        setTier("free");
      } else {
        console.error(`[gitmem:license] Validated: ${result.tier} tier`);
      }
      // Verify the write path with the FINAL tier (post-validation): catches an
      // invalid license silently downgrading writes to local files.
      void checkWritePathWithTimeout(); // GIT-102: bounded; verdict kept for health
    }).catch((err) => {
      console.error(`[gitmem:license] Validation error: ${err}`);
    });
  } else {
    // No license key to validate — verify the write path with the detected tier
    // (catches a GITMEM_TABLE_PREFIX / schema mismatch on the backward-compat path).
    void checkWritePathWithTimeout(); // GIT-102: bounded; verdict kept for health
  }

  if (hasSupabase()) {
    // Pro/Dev: Initialize local vector search in background (non-blocking)
    // This loads scars with embeddings directly from Supabase REST API
    console.error("[gitmem] Starting background cache initialization...");
    const warmupProject = configuredProject().project;
    startBackgroundInit(warmupProject);

    console.error("[gitmem] Server ready | Cache loading in background");
  } else {
    // Free tier: no Supabase cache to load
    console.error("[gitmem] Server ready | Using local storage (.gitmem/)");
  }
}
