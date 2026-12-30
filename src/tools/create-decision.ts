/**
 * create_decision Tool
 *
 * Log architectural/operational decision to the decisions table.
 * Generates embeddings client-side and writes directly to Supabase REST API,
 * eliminating the ww-mcp Edge Function dependency.
 *
 * Performance target: <3000ms
 */

import { v4 as uuidv4 } from "uuid";
import * as supabase from "../services/supabase-client.js";
import { embed, isEmbeddingAvailable } from "../services/embedding.js";
import { wrapDisplay } from "../services/display-protocol.js";
import { getAgentIdentity } from "../services/agent-detection.js";
import { writeTriplesForDecision } from "../services/triple-writer.js";
import { getEffectTracker } from "../services/effect-tracker.js";
import { hasSupabase, getTableName } from "../services/tier.js";
import { getStorage } from "../services/storage.js";
import { getProject } from "../services/session-state.js";
import {
  Timer,
  recordMetrics,
  buildPerformanceData,
} from "../services/metrics.js";
import type {
  CreateDecisionParams,
  CreateDecisionResult,
  PerformanceBreakdown,
} from "../types/index.js";
import { writeResult, notStored } from "../services/write-result.js";
import { refreshCaches } from "./retire-record.js";
import { findAmendable, findReplaceable, retireReplaced, writeAmendments, type StoredRecord } from "../services/record-lifecycle.js";

/**
 * Execute create_decision tool
 */
export async function createDecision(
  params: CreateDecisionParams
): Promise<CreateDecisionResult> {
  const timer = new Timer();
  const metricsId = uuidv4();
  const decisionId = uuidv4();
  const today = new Date().toISOString().split("T")[0];

  const decisionData: Record<string, unknown> = {
    id: decisionId,
    decision_date: today,
    title: params.title,
    decision: params.decision,
    rationale: params.rationale,
    alternatives_considered: params.alternatives_considered || [],
    personas_involved: params.personas_involved || [],
    docs_affected: params.docs_affected || [],
    linear_issue: params.linear_issue || null,
    session_id: params.session_id || null,
    project: params.project || getProject() || "default",
    created_at: new Date().toISOString(),
  };

  let replaced: StoredRecord[] = [];
  let amended: Awaited<ReturnType<typeof findAmendable>> = [];
  let checking = "supersedes";
  try {
    replaced = await findReplaceable(params.supersedes ?? [], decisionData.project as string);
    checking = "amends";
    amended = await findAmendable(params.amends ?? [], decisionData.project as string);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...notStored(),
      decision_id: "",
      errors: [message],
      performance: buildPerformanceData("create_decision", timer.stop(), 0),
      display: wrapDisplay(`Failed to log decision, nothing was saved. ${checking}: ${message}`),
    };
  }

  try {
    const breakdown: PerformanceBreakdown = {};

    if (hasSupabase()) {
      // Pro/Dev tier: Generate embedding and write to Supabase
      if (isEmbeddingAvailable()) {
        try {
          const embedStart = Date.now();
          const embeddingText = `${params.title} | ${params.decision} | ${params.rationale}`;
          const embeddingVector = await embed(embeddingText);
          const embedLatency = Date.now() - embedStart;
          if (embeddingVector) {
            decisionData.embedding = JSON.stringify(embeddingVector);
            console.error(`[create_decision] Embedding generated (${embeddingVector.length} dims)`);
          }
          breakdown.embedding = {
            latency_ms: embedLatency,
            source: "supabase",
            cache_status: "not_applicable",
            network_call: true,
          };
        } catch (embError) {
          console.warn("[create_decision] Embedding generation failed (storing without):", embError);
        }
      }

      // Write directly to Supabase REST API (bypasses ww-mcp)
      const upsertStart = Date.now();
      await supabase.directUpsert(getTableName("decisions"), decisionData);
      breakdown.upsert = {
        latency_ms: Date.now() - upsertStart,
        source: "supabase",
        cache_status: "not_applicable",
        network_call: true,
      };

      // Auto-create knowledge triples (tracked fire-and-forget)
      getEffectTracker().track("triple_write", "decision", () =>
        writeTriplesForDecision({
          id: decisionId,
          title: params.title,
          decision: params.decision,
          rationale: params.rationale,
          personas_involved: params.personas_involved,
          docs_affected: params.docs_affected,
          linear_issue: params.linear_issue,
          session_id: params.session_id,
          project: (params.project || getProject() || "default"),
          agent: getAgentIdentity(),
        })
      );
    } else {
      // Free tier: Store locally without embedding
      const upsertStart = Date.now();
      await getStorage().upsert("decisions", decisionData);
      breakdown.upsert = {
        latency_ms: Date.now() - upsertStart,
        source: "memory",
        cache_status: "not_applicable",
        network_call: false,
      };
    }

    // GIT-147: retire what this decision replaces.
    const retired = await retireReplaced(replaced, decisionId);
    const refreshNote = await refreshCaches(replaced);
    const amendments = await writeAmendments(amended, decisionId);

    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("create_decision", latencyMs, 1, {
      breakdown,
    });

    // Record metrics
    recordMetrics({
      id: metricsId,
      session_id: params.session_id,
      tool_name: "create_decision",
      tables_searched: [getTableName("decisions")],
      latency_ms: latencyMs,
      result_count: 1,
      phase_tag: "decision_capture",
      linear_issue: params.linear_issue,
      metadata: {
        project: params.project || getProject() || "default",
        alternatives_count: (params.alternatives_considered || []).length,
        write_path: "directUpsert",
      },
    }).catch(() => {});

    return {
      ...writeResult(hasSupabase()),
      decision_id: decisionId,
      performance: perfData,
      ...(retired.failed.length > 0 && { not_retired: retired.failed }),
      display: wrapDisplay([`Decision logged: "${params.title}"`, `ID: ${decisionId}`, ...retired.lines, ...amendments].join("\n") + refreshNote),
    };
  } catch (error) {
    console.error("[create_decision] Failed:", error);
    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("create_decision", latencyMs, 0);
    return {
      ...notStored(),
      decision_id: "",
      performance: perfData,
      display: wrapDisplay(`Failed to log decision`),
    };
  }
}
