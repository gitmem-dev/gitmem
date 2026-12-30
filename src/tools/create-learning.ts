/**
 * create_learning Tool
 *
 * Create scar, win, or pattern entry in the learnings table.
 * Generates embeddings client-side and writes directly to Supabase REST API,
 * eliminating the ww-mcp Edge Function dependency.
 *
 * Performance target: <3000ms
 */

import { randomUUID as uuidv4 } from "crypto";
import * as supabase from "../services/supabase-client.js";
import { embed, isEmbeddingAvailable } from "../services/embedding.js";
import { getAgentIdentity } from "../services/agent-detection.js";
import { wrapDisplay, TYPE, SEV } from "../services/display-protocol.js";
import { refreshIndexAfterWrite } from "../services/startup.js";
import { writeTriplesForLearning } from "../services/triple-writer.js";
import { generateVariantsForScar } from "../services/variant-generation.js";
import { getEffectTracker } from "../services/effect-tracker.js";
import { hasSupabase, hasVariants, getTableName } from "../services/tier.js";
import { getStorage } from "../services/storage.js";
import { getCache } from "../services/cache.js";
import { findReplaceable, retireReplaced, type StoredRecord } from "../services/record-lifecycle.js";
import { getProject } from "../services/session-state.js";
import {
  Timer,
  recordMetrics,
  buildPerformanceData,
} from "../services/metrics.js";
import type {
  CreateLearningParams,
  CreateLearningResult,
  Project,
  PerformanceBreakdown,
  ComponentPerformance,
} from "../types/index.js";
import { writeResult, notStored } from "../services/write-result.js";

/**
 * Validate scar-specific requirements
 */
function validateScar(params: CreateLearningParams): string[] {
  const errors: string[] = [];

  if (!params.severity) {
    errors.push("Scars require severity (critical, high, medium, low)");
  }

  if (!params.counter_arguments || params.counter_arguments.length < 2) {
    errors.push("Scars require at least 2 counter_arguments");
  }

  return errors;
}

/**
 * Build embedding text from learning fields
 */
function buildEmbeddingText(params: CreateLearningParams): string {
  const parts = [params.title, params.description];

  if (params.keywords?.length) {
    parts.push(params.keywords.join(", "));
  }
  if (params.domain?.length) {
    parts.push(params.domain.join(", "));
  }
  if (params.counter_arguments?.length) {
    parts.push(params.counter_arguments.join(". "));
  }

  return parts.join(" | ");
}

/**
 * Execute create_learning tool
 */
export async function createLearning(
  params: CreateLearningParams
): Promise<CreateLearningResult> {
  const timer = new Timer();
  const metricsId = uuidv4();

  // Validate based on learning type
  if (params.learning_type === "scar") {
    const errors = validateScar(params);
    if (errors.length > 0) {
      const latencyMs = timer.stop();
      const perfData = buildPerformanceData("create_learning", latencyMs, 0);
      return {
        ...notStored(),
        learning_id: "",
        embedding_generated: false,
        errors,
        performance: perfData,
        display: wrapDisplay(`Failed to create ${params.learning_type}: ${errors.join("; ")}`),
      };
    }
  }

  const learningId = uuidv4();
  const learningProject = params.project || getProject() || "default";

  // GIT-147: check what it replaces before anything is written.
  let replaced: StoredRecord[] = [];
  try {
    replaced = await findReplaceable(params.supersedes ?? [], learningProject);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...notStored(),
      learning_id: "",
      embedding_generated: false,
      errors: [message],
      performance: buildPerformanceData("create_learning", timer.stop(), 0),
      display: wrapDisplay(`Failed to create ${params.learning_type}, nothing was saved. supersedes: ${message}`),
    };
  }
  let retired: { lines: string[]; failed: string[] } = { lines: [], failed: [] };

  // Detect agent identity for persona_name
  const agentIdentity = getAgentIdentity();

  // Build learning record
  const learningData: Record<string, unknown> = {
    id: learningId,
    learning_type: params.learning_type,
    title: params.title,
    description: params.description,
    project: learningProject,
    source_linear_issue: params.source_linear_issue || null,
    keywords: params.keywords || [],
    domain: params.domain || [],
    created_at: new Date().toISOString(),
    persona_name: agentIdentity,
    source_date: new Date().toISOString().split("T")[0],
    is_active: true,
    // LLM-cooperative enforcement fields (optional)
    ...(params.why_this_matters && { why_this_matters: params.why_this_matters }),
    ...(params.action_protocol && { action_protocol: params.action_protocol }),
    ...(params.self_check_criteria && { self_check_criteria: params.self_check_criteria }),
  };

  // GIT-76: applies_when is universal, not win-specific.
  //
  // It sat inside the `win` branch below since the monorepo extraction
  // (d0530f7, 2026-02-03), so every scar and pattern written by this package
  // validated the field, reported success, and discarded it. The corpus shows
  // the split cleanly: records from Dec 2025 carry values, everything written
  // here since is [].
  //
  // It is also the single most decision-relevant field for an APPLYING/N_A
  // call in confirm_scars, so its absence degraded scar utility and not merely
  // fidelity — which is how the GIT-74 token audit found it: the compact tier
  // had nothing to render.
  // GIT-76/R13b: problem_context and solution_approach had the identical
  // defect at the identical site — assigned only in the `win` branch, so a
  // scar or pattern that submitted them had them validated, acknowledged and
  // discarded. Fixing applies_when alone would have shipped the same bug twice
  // beside its own fix, so all three are normalized together here.
  //
  // The rule this section now encodes: a field the schema accepts is a field
  // the row stores, for every learning_type. Type-specific blocks below are for
  // fields that are genuinely type-specific (counter_arguments on scars) or for
  // per-type defaults — never for deciding whether a universal field survives.
  const universalOptionalFields = [
    "applies_when",
    "problem_context",
    "solution_approach",
  ] as const;

  for (const field of universalOptionalFields) {
    if (params[field] !== undefined) {
      learningData[field] = params[field];
    }
  }

  // Add type-specific fields
  if (params.learning_type === "scar") {
    learningData.severity = params.severity;
    learningData.scar_type = params.scar_type || "process";
    learningData.counter_arguments = params.counter_arguments;
  }

  if (params.learning_type === "win") {
    // Wins have always written these two as "" rather than leaving them absent.
    // GIT-76's acceptance requires win behaviour unchanged, so the empty-string
    // floor is preserved here rather than folded into the universal loop.
    learningData.problem_context ??= "";
    learningData.solution_approach ??= "";
    learningData.severity = params.severity || "medium";
  }

  if (params.learning_type === "pattern") {
    learningData.severity = params.severity || "low";
  }

  // GIT-76/R13b: anti_pattern had no branch at all, so it fell through with no
  // severity — the same class of omission, one level up. "medium" matches win's
  // neutral default; the value is a cheap correction if it should sit higher.
  if (params.learning_type === "anti_pattern") {
    learningData.severity = params.severity || "medium";
  }

  // GIT-118: set when the recall index could not be refreshed after the write.
  let indexNotRefreshed: string | null = null;

  try {
    let embeddingGenerated = false;
    const breakdown: PerformanceBreakdown = {};

    if (hasSupabase()) {
      // Pro/Dev tier: Generate embedding and write to Supabase
      if (isEmbeddingAvailable()) {
        try {
          const embedStart = Date.now();
          const embeddingText = buildEmbeddingText(params);
          const embeddingVector = await embed(embeddingText);
          const embedLatency = Date.now() - embedStart;
          if (embeddingVector) {
            // Supabase pgvector expects a JSON string for vector columns
            learningData.embedding = JSON.stringify(embeddingVector);
            embeddingGenerated = true;
            console.error(`[create_learning] Embedding generated (${embeddingVector.length} dims)`);
          }
          breakdown.embedding = {
            latency_ms: embedLatency,
            source: "supabase",
            cache_status: "not_applicable",
            network_call: true,
          };
        } catch (embError) {
          // Non-fatal: store without embedding, log warning
          console.warn("[create_learning] Embedding generation failed (storing without):", embError);
        }
      } else {
        console.warn("[create_learning] No embedding provider configured — storing without embedding");
      }

      console.error(`[create_learning] Attempting directUpsert for learning ${learningId}`);
      console.error(`[create_learning] Learning type: ${params.learning_type}, Project: ${params.project || getProject() || "default"}`);

      // Write directly to Supabase REST API (bypasses ww-mcp)
      const upsertStart = Date.now();
      const writeResult = await supabase.directUpsert<{ id: string }>(getTableName("learnings"), learningData);
      const upsertLatency = Date.now() - upsertStart;
      breakdown.upsert = {
        latency_ms: upsertLatency,
        source: "supabase",
        cache_status: "not_applicable",
        network_call: true,
      };

      // Defense in depth - verify write succeeded
      // directUpsert now throws on empty result, but explicit check documents expectation
      if (!writeResult || !writeResult.id) {
        throw new Error(
          `Write verification failed: directUpsert returned ${writeResult ? 'record without id' : 'null/undefined'}. ` +
          `Expected record with id field.`
        );
      }

      console.error(`[create_learning] directUpsert succeeded, verified ID: ${writeResult.id}`);

      // Auto-create knowledge triples (tracked fire-and-forget)
      getEffectTracker().track("triple_write", "learning", () =>
        writeTriplesForLearning({
          id: learningId,
          learning_type: params.learning_type,
          title: params.title,
          description: params.description,
          scar_type: params.scar_type,
          source_linear_issue: params.source_linear_issue,
          persona_name: agentIdentity,
          domain: params.domain,
          project: (params.project || getProject() || "default"),
        })
      );

      // Auto-generate A/B testing variants for scars (tracked fire-and-forget).
      // Dev tier only (GIT-106): customer schemas do not provision the variant tables.
      if (params.learning_type === "scar" && hasVariants()) {
        getEffectTracker().track("variant_generation", "learning", () =>
          generateVariantsForScar({
            id: learningId,
            title: params.title,
            description: params.description,
            counter_arguments: params.counter_arguments,
            action_protocol: params.action_protocol,
            self_check_criteria: params.self_check_criteria,
            why_this_matters: params.why_this_matters,
            keywords: params.keywords,
            domain: params.domain,
          })
        );
      }

      // Retire what it replaces first, so one index refresh covers both.
      retired = await retireReplaced(replaced, learningId);
      if (replaced.length > 0) await getCache().clear();

      // Refresh the local index so the next recall sees the new learning.
      // GIT-118: awaited and reported. It was fire-and-forget, and a failed
      // reload emptied the index while create_learning said nothing. The
      // learning itself is saved either way; only recall's view of it waits.
      const project = (params.project || getProject() || "default") as Project;
      try {
        const refreshed = await refreshIndexAfterWrite(project);
        if (!refreshed.success) indexNotRefreshed = refreshed.error ?? "reload failed";
      } catch (err) {
        indexNotRefreshed = err instanceof Error ? err.message : String(err);
      }
    } else {
      // Free tier: Store locally without embedding
      console.error(`[create_learning] Storing locally: ${learningId}`);
      const upsertStart = Date.now();
      await getStorage().upsert("learnings", learningData);
      retired = await retireReplaced(replaced, learningId);
      breakdown.upsert = {
        latency_ms: Date.now() - upsertStart,
        source: "memory",
        cache_status: "not_applicable",
        network_call: false,
      };
    }

    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("create_learning", latencyMs, 1, {
      breakdown,
    });

    // Record metrics
    recordMetrics({
      id: metricsId,
      tool_name: "create_learning",
      tables_searched: [getTableName("learnings")],
      latency_ms: latencyMs,
      result_count: 1,
      phase_tag: "learning_capture",
      metadata: {
        learning_type: params.learning_type,
        project: params.project || getProject() || "default",
        embedding_generated: embeddingGenerated,
        write_path: "directUpsert",
      },
    }).catch(() => {});

    const te = TYPE[params.learning_type] || "·";
    const se = params.severity ? (SEV[params.severity] || "") + " " : "";

    return {
      ...writeResult(hasSupabase()),
      learning_id: learningId,
      embedding_generated: embeddingGenerated,
      performance: perfData,
      ...(indexNotRefreshed !== null && { index_refreshed: false }),
      ...(retired.failed.length > 0 && { not_retired: retired.failed }),
      display: wrapDisplay(
        `${te} Created ${params.learning_type}: "${params.title}"\n${se}ID: ${learningId}` +
        retired.lines.map((l) => `\n${l}`).join("") +
        (indexNotRefreshed !== null
          ? `\nRecall index NOT refreshed (${indexNotRefreshed}). The learning is saved; recall will find it after the next successful reload (retrying in the background).`
          : "")
      ),
    };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error("[create_learning] Failed:", error);
    console.error("[create_learning] Error details:", errorMsg);
    const latencyMs = timer.stop();
    const perfData = buildPerformanceData("create_learning", latencyMs, 0);
    return {
      ...notStored(),
      learning_id: "",
      embedding_generated: false,
      errors: [errorMsg],
      performance: perfData,
      display: wrapDisplay(`Failed to create learning: ${errorMsg}`),
    };
  }
}
