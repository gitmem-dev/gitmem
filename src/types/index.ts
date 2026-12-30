/**
 * GitMem MCP Server Types
 */

// Tier type (re-exported from tier.ts for convenience)
export type { GitMemTier } from "../services/tier.js";

// Data source types for cache instrumentation
export type DataSource = "local_cache" | "supabase" | "memory";
export type CacheStatus = "hit" | "miss" | "expired" | "bypassed" | "not_applicable";

// Per-component performance breakdown
export interface ComponentPerformance {
  latency_ms: number;
  source: DataSource;
  cache_status: CacheStatus;
  network_call: boolean;
}

// Detailed performance breakdown for test harness validation
export interface PerformanceBreakdown {
  // Read operations
  last_session?: ComponentPerformance;
  scar_search?: ComponentPerformance;
  decisions?: ComponentPerformance;
  wins?: ComponentPerformance;
  session_create?: ComponentPerformance;
  // Write operations
  embedding?: ComponentPerformance;
  upsert?: ComponentPerformance;
  storage_write?: ComponentPerformance;
}

// Performance data included in all tool results
export interface PerformanceData {
  // Legacy fields (maintained for backward compatibility)
  latency_ms: number;
  target_ms: number;
  meets_target: boolean;
  result_count: number;
  memories_surfaced?: string[];
  similarity_scores?: number[];

  // Detailed instrumentation for test harness
  total_latency_ms?: number;           // Alias for latency_ms (test harness format)
  network_calls_made?: number;          // PRIMARY METRIC - count of network round-trips
  fully_local?: boolean;                // true only if network_calls_made === 0
  breakdown?: PerformanceBreakdown;     // Per-component details

  // Cache fields
  cache_hit?: boolean;
  cache_age_ms?: number;

  // Search mode
  search_mode?: "local" | "remote";
}

// Agent identities (execution environments)
export type AgentIdentity =
  | "cli"
  | "desktop"
  | "autonomous"
  | "local"
  | "cloud"
  | "Unknown";

export type Project = string;

// Thread lifecycle types ()
export type ThreadStatus = "open" | "resolved";

export interface ThreadObject {
  /** Unique identifier: "t-" + 8 hex chars (e.g., "t-a1b2c3d4") */
  id: string;
  /** Thread text description */
  text: string;
  /** Current status */
  status: ThreadStatus;
  /** ISO timestamp when thread was first created */
  created_at: string;
  /** ISO timestamp when thread was last touched/referenced (Supabase-sourced) */
  last_touched_at?: string;
  /** ISO timestamp when thread was resolved */
  resolved_at?: string;
  /** Session ID that created this thread */
  source_session?: string;
  /** Session ID that resolved this thread */
  resolved_by_session?: string;
  /**
   * GIT-117: a close could not write this thread (or its resolution) to the
   * durable store. Kept locally, whatever its age, and preferred over the
   * store's copy until a later close writes it.
   */
  sync_pending?: boolean;
  /** Brief resolution note */
  resolution_note?: string;
}

// Thread suggestion types (Phase 5: Implicit Thread Detection)
export type ThreadSuggestionStatus = "pending" | "promoted" | "dismissed";

export interface ThreadSuggestion {
  /** Unique identifier: "ts-" + 8 hex chars */
  id: string;
  /** Suggested thread description (derived from session title) */
  text: string;
  /** Embedding vector for dedup against future suggestions */
  embedding: number[] | null;
  /** Session IDs that contributed to this suggestion (3+ required) */
  evidence_sessions: string[];
  /** Average cosine similarity across evidence sessions */
  similarity_score: number;
  /** Current status */
  status: ThreadSuggestionStatus;
  /** Thread ID if promoted to open thread */
  promoted_thread_id?: string;
  /** Number of times dismissed */
  dismissed_count: number;
  /** ISO timestamp when suggestion was first created */
  created_at: string;
  /** ISO timestamp of last update */
  updated_at: string;
}

// Detected environment from agent detection
export interface DetectedEnvironment {
  entrypoint: string | null;
  docker: boolean;
  hostname: string;
  agent: AgentIdentity;
}

// Session start parameters and result
export interface SessionStartParams {
  agent_identity?: AgentIdentity;
  linear_issue?: string;
  issue_title?: string;
  issue_description?: string;
  issue_labels?: string[];
  project?: Project;
  /** Force overwrite of existing active session */
  force?: boolean;
  /** GIT-103: the client chat this session belongs to, as the SessionStart hook names it. */
  chat_id?: string;
}

export interface LastSession {
  id: string;
  title: string;
  date: string;
  key_decisions: string[];
  /** Used internally for PROJECT STATE extraction — not included in MCP result */
  open_threads: (string | ThreadObject)[];
}

export interface LearningSearchOptions {
  /** Learning types to leave out, e.g. ["win"]. */
  excludeTypes?: string[];
  /** Leave out the starter scars `init --starters` adds. */
  excludeStarters?: boolean;
  /** Free tier: only records about the same thing as the query (see sharesTopic). Vector search has absolute scores and a threshold instead. */
  onTopic?: boolean;
}

export interface RelevantScar {
  id: string;
  title: string;
  learning_type?: string;
  severity: string;
  description: string;
  counter_arguments: string[];
  similarity: number;
  // LLM-cooperative enforcement fields
  why_this_matters?: string;
  action_protocol?: string[];
  self_check_criteria?: string[];
  // Behavioral decay multiplier (organic scar lifecycle)
  decay_multiplier?: number;
  // Starter scar flag for deprioritization
  is_starter?: boolean;
}

export interface RecentDecision {
  id: string;
  title: string;
  decision: string;
  date: string;
  /** GIT-147: what later decisions changed in it. */
  amended?: string[];
}

export interface RecentWin {
  id: string;
  title: string;
  description: string;
  date: string;
  source_issue?: string;
}

export interface SessionStartResult {
  session_id: string;
  agent: AgentIdentity;
  detected_environment?: DetectedEnvironment;
  last_session?: LastSession | null;
  /** PROJECT STATE thread extracted from last session (if present) */
  project_state?: string;
  /** Aggregated open threads across last 5 sessions (deduplicated, migrated to objects) */
  open_threads?: ThreadObject[];
  // recently_resolved removed — available via list_threads --include-resolved
  /** Phase 5: Suggested threads inferred from recurring session topics */
  suggested_threads?: ThreadSuggestion[];
  relevant_scars?: RelevantScar[];
  recent_decisions?: RecentDecision[];
  /** Cross-agent rapport summaries from recent sessions */
  rapport_summaries?: { agent: string; summary: string; date: string }[];
  recent_wins?: RecentWin[];
  performance?: PerformanceData;
  /** Whether this session was resumed from an existing active session */
  resumed?: boolean;
  /**
   * GIT-86: no project was passed, so the resumed session's project was used.
   * The display names it, so the caller can see which namespace it is in.
   */
  project_from_resumed_session?: boolean;
  /** GIT-144: nothing named a project, so the session is in "default" */
  project_unnamed?: boolean;
  /** Whether this result is from a mid-session refresh (no new session created) */
  refreshed?: boolean;
  /** Message explaining session state */
  message?: string;
  /** Asciinema recording path for session replay (from GITMEM_RECORDING_PATH env var) */
  recording_path?: string;
  /** Resolved .gitmem directory path */
  gitmem_dir?: string;
  /**
   * GIT-137: where session_close looks first for this session's payload file. Optional route:
   * the documented one is passing closing_reflection to session_close as a parameter.
   */
  closing_payload_path?: string;
  /** The fields session_close accepts, as parameters or in the payload file */
  closing_payload_schema?: Record<string, unknown>;
  /** Project namespace for this session */
  project?: string;
  /** Pre-formatted display string for consistent CLI output */
  display?: string;
}

// Session close parameters and result
export type CloseType = "standard" | "quick" | "autonomous" | "retroactive";

export interface ClosingReflection {
  what_broke: string;
  what_took_longer: string;
  do_differently: string;
  what_worked: string;
  wrong_assumption: string;
  scars_applied: string[];
  /** Q7: What from this session should be captured as institutional memory? */
  institutional_memory_items?: string;
  /** Q8: How did the human prefer to work this session? */
  collaborative_dynamic?: string;
  /** Q9: What collaborative dynamic worked or didn't work? */
  rapport_notes?: string;
}

/**
 * Task completion proof for standard close
 *
 * Enforces that each step in the closing protocol was actually completed.
 * Timestamps must be in logical order and human_response requires minimum gap.
 */
export interface TaskCompletion {
  /** ISO timestamp when the reflection questions were displayed to human (Task 1) */
  questions_displayed_at: string;
  /** ISO timestamp when agent finished answering all questions (Task 2) */
  reflection_completed_at: string;
  /** ISO timestamp when agent asked human for corrections (Task 3) */
  human_asked_at: string;
  /** Human's response - "none", "no corrections", or actual corrections (Task 4) */
  human_response: string;
  /** ISO timestamp when human responded (Task 4) - must be >= 3 seconds after human_asked_at */
  human_response_at: string;
}

export interface SessionDecision {
  title: string;
  decision: string;
  rationale: string;
  alternatives_considered?: string[];
}

export interface SessionCloseParams {
  session_id: string;
  /** GIT-122: alias of session_id for clients/proxies that strip a parameter named session_id. */
  gitmem_session_id?: string;
  close_type: CloseType;
  /** Task completion proof - REQUIRED for standard close */
  task_completion?: TaskCompletion;
  closing_reflection?: ClosingReflection;
  human_corrections?: string;
  decisions?: SessionDecision[];
  open_threads?: (string | ThreadObject)[];
  /** Optional PROJECT STATE that auto-prepends to open_threads[0] */
  project_state?: string;
  learnings_created?: (string | Record<string, unknown>)[];
  linear_issue?: string;
  ceremony_duration_ms?: number; // End-to-end ceremony duration from agent perspective
  scars_to_record?: ScarUsageEntry[]; // Optional: scars to record as part of close
  /** Capture full conversation transcript to Supabase storage (defaults to true for CLI/DAC) */
  capture_transcript?: boolean;
  /** Explicit transcript file path (overrides automatic detection) */
  transcript_path?: string;
  /** GIT-122: replace an existing close. Without it, closing a closed session is refused. */
  reclose?: boolean;
}

export interface CloseCompliance {
  close_type: CloseType;
  agent: AgentIdentity;
  checklist_displayed: boolean;
  questions_answered_by_agent: boolean;
  human_asked_for_corrections: boolean;
  learnings_stored: number;
  scars_applied: number;
  ceremony_duration_ms?: number; // Optional: end-to-end ceremony duration
  retroactive?: boolean; // Optional: marks sessions created post-mortem
  /** GIT-122: the session saved but some threads did not sync; the close may be retried. */
  partial_persist?: boolean;
}

/**
 * GIT-101: the contract every write tool answers with — where the record
 * landed and whether it survives this machine. See services/write-result.ts.
 */
export type StoredIn = "supabase" | "local" | "local_only" | null;
export interface WriteResult {
  /** durable || !hasSupabase(), and false when nothing was stored. */
  success: boolean;
  /** Whether what was stored survives this machine. */
  durable: boolean;
  /** Names the store in-band. */
  stored_in: StoredIn;
}

export interface SessionCloseResult extends WriteResult {
  session_id: string;
  close_compliance: CloseCompliance;
  validation_errors?: string[];
  performance: PerformanceData;
  /** Pre-formatted display string for consistent CLI output */
  display?: string;
}

// Learning types
export type LearningType = "scar" | "win" | "pattern" | "anti_pattern";
export type ScarSeverity = "critical" | "high" | "medium" | "low";

export interface CreateLearningParams {
  learning_type: LearningType;
  title: string;
  description: string;
  severity?: ScarSeverity;
  scar_type?: string;
  counter_arguments?: string[];
  problem_context?: string;
  solution_approach?: string;
  applies_when?: string[];
  domain?: string[];
  keywords?: string[];
  source_linear_issue?: string;
  project?: Project;
  // LLM-cooperative enforcement fields
  why_this_matters?: string;
  action_protocol?: string[];
  self_check_criteria?: string[];
  /** GIT-147: ids of the records this one replaces. */
  supersedes?: string[];
}

export interface CreateLearningResult extends WriteResult {
  learning_id: string;
  embedding_generated: boolean;
  /** GIT-118: false when the recall index could not be refreshed after the write. */
  index_refreshed?: boolean;
  /** GIT-147: records named in supersedes that are still active because retiring them failed. */
  not_retired?: string[];
  /** Error details when success=false */
  errors?: string[];
  display?: string;
  performance: PerformanceData;
}

// Decision types
export interface CreateDecisionParams {
  title: string;
  decision: string;
  rationale: string;
  alternatives_considered?: string[];
  personas_involved?: string[];
  docs_affected?: string[];
  linear_issue?: string;
  session_id?: string;
  project?: Project;
  /** GIT-147: ids of the records this one replaces. */
  supersedes?: string[];
  /** GIT-147: decisions this one changes in part. They stay in force. */
  amends?: Array<{ id: string; what_changed: string }>;
}

export interface CreateDecisionResult extends WriteResult {
  decision_id: string;
  /** GIT-147: records named in supersedes that are still active because retiring them failed. */
  not_retired?: string[];
  /** Error details when success=false */
  errors?: string[];
  display?: string;
  performance: PerformanceData;
}

// Surfaced scar tracking (persisted from session_start and recall)
export interface SurfacedScar {
  scar_id: string;
  scar_title: string;
  scar_severity: string;
  surfaced_at: string; // ISO timestamp
  source: "session_start" | "recall";
  variant_id?: string; // UUID of assigned variant from scar_enforcement_variants
  writer?: WriterIdentity; // GIT-128: which process recorded the surfacing
  /**
   * GIT-143: the session this scar was recalled under. One gitmem server can
   * serve several chats at once (the desktop app runs one for all of them), so
   * the session file a scar lands in is not proof of whose scar it is.
   * Absent on entries written before GIT-143: treat those as the file's own.
   */
  session_id?: string;
}

/**
 * GIT-128: who wrote an entry into a session, and who owns a session.
 *
 * server_pid is the gitmem server process; client_pid is the process that
 * launched it (Claude Code, the desktop app, Cursor), found by skipping the
 * npx/npm wrappers in between. A server restart changes server_pid and keeps
 * client_pid, which is how a restart is told apart from another client.
 */
export interface WriterIdentity {
  agent: AgentIdentity;
  server_pid: number;
  client_pid: number | null;
  client?: string; // MCP clientInfo name/version, when the client sent one
}

// Scar confirmation decisions (refute-or-obey protocol for CLI)
export type ConfirmationDecision = "APPLYING" | "N_A" | "REFUTED";

// Relevance feedback for recall quality improvement
export type ScarRelevance = "high" | "low" | "noise";

export interface ScarConfirmation {
  scar_id: string;
  scar_title: string;
  decision: ConfirmationDecision;
  evidence: string;
  confirmed_at: string; // ISO timestamp
  relevance?: ScarRelevance; // Optional relevance rating
  writer?: WriterIdentity; // GIT-128: which process recorded the confirmation
  session_id?: string; // GIT-143: the session that confirmed it (see SurfacedScar.session_id)
}

export interface ConfirmScarsParams {
  confirmations: Array<{
    scar_id: string;
    decision: ConfirmationDecision;
    evidence: string;
    relevance?: ScarRelevance; // Optional relevance rating
  }>;
  /** GIT-143: confirm only the scars this session recalled. */
  session_id?: string;
  /** GIT-143: alias of session_id for proxies that strip a parameter named session_id. */
  gitmem_session_id?: string;
}

export interface ConfirmScarsResult {
  valid: boolean;
  errors: string[];
  confirmations: ScarConfirmation[];
  missing_scars: string[]; // scar titles not confirmed
  formatted_response: string;
  display?: string;
  performance: PerformanceData;
}

// End-of-session scar reflection (mirrors CODA-1's [Scar Reflection])
export type ReflectionOutcome = "OBEYED" | "REFUTED";

export interface ScarReflection {
  scar_id: string;
  scar_title: string;
  outcome: ReflectionOutcome;
  evidence: string;
  reflected_at: string; // ISO timestamp
}

export interface ReflectScarsParams {
  reflections: Array<{
    scar_id: string;
    outcome: ReflectionOutcome;
    evidence: string;
  }>;
}

export interface ReflectScarsResult {
  valid: boolean;
  errors: string[];
  reflections: ScarReflection[];
  missing_scars: string[]; // scar titles not reflected
  formatted_response: string;
  display?: string;
  performance: PerformanceData;
}

// Scar usage tracking
export type ReferenceType = "explicit" | "implicit" | "acknowledged" | "refuted" | "none";

export interface RecordScarUsageParams {
  scar_id: string;
  issue_id?: string;
  issue_identifier?: string;
  session_id?: string; // Session tracking for non-issue contexts
  agent?: string; // Agent identity for analytics
  surfaced_at: string;
  acknowledged_at?: string;
  reference_type: ReferenceType;
  reference_context: string;
  execution_successful?: boolean;
  variant_id?: string; // UUID of assigned variant for A/B testing
}

export interface RecordScarUsageResult extends WriteResult {
  usage_id: string;
  /** Error details when success=false */
  errors?: string[];
  display?: string;
  performance: PerformanceData;
}

// Batch scar usage tracking
export interface ScarUsageEntry {
  scar_identifier: string; // Can be UUID or title/description
  issue_id?: string;
  issue_identifier?: string;
  session_id?: string; // Session tracking for non-issue contexts
  agent?: string; // Agent identity for analytics
  surfaced_at: string;
  acknowledged_at?: string;
  reference_type: ReferenceType;
  reference_context: string;
  execution_successful?: boolean;
  variant_id?: string; // UUID of assigned variant for A/B testing
}

export interface RecordScarUsageBatchParams {
  scars: ScarUsageEntry[];
  project?: Project;
}

export interface RecordScarUsageBatchResult extends WriteResult {
  usage_ids: string[];
  resolved_count: number;
  failed_count: number;
  failed_identifiers?: string[];
  /** Why the batch failed (set when success is false) */
  error?: string;
  display?: string;
  performance: PerformanceData;
}

// Supabase client types
export interface SupabaseListOptions {
  table: string;
  columns?: string;  // Comma-separated column names to select (default: *)
  filters?: Record<string, unknown>;
  limit?: number;
  orderBy?: {
    column: string;
    ascending?: boolean;
  };
}

export interface SupabaseSearchOptions {
  query: string;
  tables?: string[];
  match_count?: number;
  project?: Project;
}

// Transcript types
export interface SaveTranscriptParams {
  session_id: string;
  transcript: string;
  format?: "json" | "markdown";
  project?: Project;
}

export interface SaveTranscriptResult {
  success: boolean;
  transcript_path?: string;
  size_bytes?: number;
  size_kb?: number;
  estimated_tokens?: number;
  error?: string;
  performance: PerformanceData;
}

export interface GetTranscriptParams {
  session_id: string;
}

export interface GetTranscriptResult {
  success: boolean;
  transcript?: string;
  transcript_path?: string;
  size_bytes?: number;
  error?: string;
  performance: PerformanceData;
}

// --- GitMem v2 Phase 2: Multi-Agent Observations ---

export type ObservationSeverity = "info" | "warning" | "scar_candidate";

export interface Observation {
  source: string;
  text: string;
  severity: ObservationSeverity;
  context?: string;
  absorbed_at?: string;
}

export interface SessionChild {
  type: "sub_agent" | "teammate";
  role: string;
  task_description: string;
  scars_inherited: string[];
  observations_returned: Observation[];
  started_at: string;
  ended_at?: string;
}

export interface AbsorbObservationsParams {
  task_id?: string;
  observations: Observation[];
}

export interface AbsorbObservationsResult {
  absorbed: number;
  scar_candidates: number;
  suggestions: string[];
  display?: string;
  performance: PerformanceData;
}

// --- Thread Lifecycle Tool Types () ---

export interface ListThreadsParams {
  /** Filter by status (default: "open") */
  status?: ThreadStatus;
  /** Include recently resolved threads (default: false) */
  include_resolved?: boolean;
  project?: Project;
}

export interface ListThreadsResult {
  threads: ThreadObject[];
  total_open: number;
  total_resolved: number;
  display?: string;
  performance: PerformanceData;
}

export interface ResolveThreadParams {
  /** Thread ID for exact resolution (e.g., "t-a1b2c3d4") */
  thread_id?: string;
  /** Fuzzy text match against thread descriptions */
  text_match?: string;
  /** Brief note explaining resolution */
  resolution_note?: string;
}

export interface ResolveThreadResult extends WriteResult {
  resolved_thread?: ThreadObject;
  /** Threads that were also resolved via duplicate cascade */
  also_resolved?: ThreadObject[];
  error?: string;
  display?: string;
  performance: PerformanceData;
}

// --- Multi-Session Concurrency ---

/** A single entry in the active-sessions registry */
export interface ActiveSessionEntry {
  session_id: string;
  agent: AgentIdentity;
  started_at: string; // ISO-8601
  hostname: string; // os.hostname()
  pid: number; // process.pid of the server that serves the session
  project: Project;
  client_pid?: number; // GIT-128: the client that launched that server (hooks match on it)
  chat_id?: string; // GIT-103: the chat it belongs to; one server can serve several
}

/** The shape of .gitmem/active-sessions.json on disk */
export interface ActiveSessionsRegistry {
  sessions: ActiveSessionEntry[];
}
