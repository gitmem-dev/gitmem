#!/usr/bin/env node
/**
 * Blank-Supabase venue driver (GIT-97 / GIT-98).
 *
 * Runs the BUILT server (dist/index.js) over stdio, Pro tier, against a Supabase
 * project that has schema/setup.sql and nothing else — no edge functions — which
 * is what every customer project looks like. Each run gets an isolated HOME and
 * GITMEM_DIR. Every fetch the server makes is logged by blank-supabase-netlog.mjs.
 *
 * Embeddings come from a local fake Ollama endpoint (deterministic bag-of-words
 * hashing into 1536 dims), so no embedding API key is needed and all measured
 * network traffic is venue traffic.
 *
 * Usage (build first: npm run build):
 *   VENUE_ENV=/path/outside/repo/.env node tests/e2e/blank-supabase.mjs flow   --label main --out <dir>
 *   VENUE_ENV=/path/outside/repo/.env node tests/e2e/blank-supabase.mjs egress --label pr31 --out <dir> [--rows 250] [--usage 5]
 *   VENUE_ENV=/path/outside/repo/.env node tests/e2e/blank-supabase.mjs projects --label git86 --out <dir>
 *
 *   flow   session_start -> list_threads -> recall -> confirm_scars -> create_thread
 *          -> list_threads -> session_close -> health, with a local threads.json that
 *          deliberately differs from the remote thread table.
 *   egress bytes received from the venue on a cold start, a warm start, and around
 *          two session_starts (GIT-98 disk cache). --usage N seeds N scars with
 *          >=3 usage rows so refresh_scar_behavioral_scores() has work to do.
 *          Fails if any start after the cold one downloads the whole index again
 *          (GIT-98 per-row delta).
 *   projects one server process serving two projects, as the desktop app does (GIT-86):
 *          session_start(X), session_start(Y), session_start(X), session_start({}),
 *          session_start(X, force). A session of one project is never resumed,
 *          displaced or superseded by a call for another.
 *
 * VENUE_ENV is a KEY=VALUE file OUTSIDE the repo defining SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY and VENUE_REF. Credentials are never committed.
 * The driver WIPES the gitmem tables of that project before seeding. It refuses
 * to run unless SUPABASE_URL is exactly https://<VENUE_REF>.supabase.co and the
 * ref is not on the deny list below.
 *
 * Exit status: 0 = every 4xx/5xx from /rest/v1/ or /functions/v1/ is on
 * EXPECTED_FAILURES, no request reached /functions/v1/ at all, and (flow) the
 * session_start thread count equals list_threads; 1 = any of those violated;
 * 2 = usage/config error.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DENY_REFS = new Set(["cjptxyezuxdiinufgrrm"]); // production GitMem — never touch

/**
 * Known venue failures. Any other 4xx/5xx from /rest/v1/ or /functions/v1/
 * fails the run. Each entry names the ticket that removes it — delete the entry
 * when that ticket merges, so this list only shrinks. An entry allows a failure;
 * it does not require one (a failure may be intermittent).
 */
/**
 * Not defects: the store capability probe (src/services/store-columns.ts) is a
 * read-only one-row SELECT that is SUPPOSED to 400/404 when a store lacks an
 * optional column or table — that answer is how gitmem avoids writing it.
 * Matched on exact shape only: GET ?select=<optional columns>&limit=1.
 */
const OPTIONAL_COLUMNS = new Set([
  // production-only session columns (session-columns.ts PRODUCTION_ONLY_SESSION_COLUMNS)
  "blocked_by", "children", "claude_code_session_id", "compacted", "compacted_at", "compacted_summary",
  "handover_linear_slug", "insights", "metrics", "pre_compaction_summary", "task_observations",
  "archived_at",
]);
function isCapabilityProbe(r) {
  if (r.method !== "GET" || !(r.status === 400 || r.status === 404)) return false;
  const q = new URLSearchParams(r.query);
  if ([...q.keys()].sort().join(",") !== "limit,select" || q.get("limit") !== "1") return false;
  const cols = (q.get("select") || "").split(",");
  if (cols.length === 1 && cols[0] === "id") return /transcript_chunks$/.test(r.path); // table probe
  return cols.every((c) => OPTIONAL_COLUMNS.has(c));
}

const EXPECTED_FAILURES = [
];
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const SERVER = join(REPO, "dist/index.js");
const NETLOG_PRELOAD = join(HERE, "blank-supabase-netlog.mjs");
const DIM = 1536;
const PROJECT = "blank-venue";

// ---------------------------------------------------------------- args / env
const mode = process.argv[2];
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const label = arg("label", "run");
const outDir = resolve(arg("out", join(tmpdir(), `blank-supabase-${label}`)));
const seedRows = Number(arg("rows", "250"));
/** Configuration problems end the run with a plain message, never a stack trace. */
function configError(message) {
  console.error(`[driver] ${message}`);
  process.exit(2);
}
if (!["flow", "egress", "projects"].includes(mode)) {
  configError("usage: blank-supabase.mjs flow|egress|projects --label <l> --out <dir> [--rows N] [--usage N]");
}

const venueEnvPath = process.env.VENUE_ENV;
if (!venueEnvPath) {
  configError("VENUE_ENV is not set. Point it at a KEY=VALUE file outside the repo with SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and VENUE_REF.");
}
if (!existsSync(venueEnvPath)) configError(`VENUE_ENV file not found: ${venueEnvPath}`);
let venue;
try {
  venue = Object.fromEntries(
    readFileSync(venueEnvPath, "utf8")
      .split("\n").filter((l) => l.includes("=") && !l.trimStart().startsWith("#"))
      .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()])
  );
} catch (err) {
  configError(`Cannot read VENUE_ENV file ${venueEnvPath}: ${err.message}`);
}
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, VENUE_REF } = venue;
const missingKeys = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "VENUE_REF"].filter((k) => !venue[k]);
if (missingKeys.length) configError(`VENUE_ENV file ${venueEnvPath} is missing: ${missingKeys.join(", ")}`);
if (DENY_REFS.has(VENUE_REF) || SUPABASE_URL !== `https://${VENUE_REF}.supabase.co`) {
  configError(`Refusing to run against ${SUPABASE_URL} (ref ${VENUE_REF}). Only a disposable venue whose URL is https://<VENUE_REF>.supabase.co is allowed; production is denied.`);
}
if (!existsSync(SERVER)) configError(`Build first (npm run build): ${SERVER} is missing`);
mkdirSync(outDir, { recursive: true });
const VENUE_HOST = new URL(SUPABASE_URL).host;
console.log(`[driver] target venue: ${SUPABASE_URL} (ref ${VENUE_REF}) mode=${mode} label=${label}`);

// ---------------------------------------------------------------- venue REST (driver-side seeding)
const rest = async (method, path, body, extraHeaders = {}) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
};
const WIPE_ORDER = [
  "gitmem_scar_usage", "gitmem_decisions", "gitmem_threads", "knowledge_triples",
  "gitmem_query_metrics", "scar_enforcement_variants", "gitmem_learnings", "gitmem_sessions",
];
async function wipeVenue() {
  for (const t of WIPE_ORDER) await rest("DELETE", `${t}?id=not.is.null`);
}
async function count(table, filter = "") {
  const res = await rest("HEAD", `${table}?select=id${filter}`, undefined, { Prefer: "count=exact", Range: "0-0" });
  return Number((res.headers.get("content-range") || "*/-1").split("/")[1]);
}

// ---------------------------------------------------------------- fake embeddings (Ollama /api/embed shape)
function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
function embed(text) {
  const v = new Array(DIM).fill(0);
  const words = String(text).toLowerCase().match(/[a-z0-9]+/g) || ["empty"];
  for (const w of words) for (let k = 0; k < 3; k++) {
    const h = fnv(`${k}:${w}`);
    v[h % DIM] += (h & 1) ? 1 : -1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => Math.round((x / n) * 1e6) / 1e6);
}
async function startFakeOllama() {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls++;
      const { input } = JSON.parse(body || "{}");
      const inputs = Array.isArray(input) ? input : [input];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "fake", embeddings: inputs.map(embed) }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close(), calls: () => calls };
}

// ---------------------------------------------------------------- server process
function isolatedHome(tag) {
  const home = mkdtempSync(join(tmpdir(), `gitmem-venue-${tag}-`));
  const gitmemDir = join(home, ".gitmem");
  mkdirSync(gitmemDir, { recursive: true });
  return { home, gitmemDir };
}
const STRIP = /^(OPENAI_API_KEY|OPENROUTER_API_KEY|GITMEM_|SUPABASE_|OLLAMA_|NODE_OPTIONS$|CLAUDE_CODE_ENTRYPOINT$)/;
async function startServer({ home, gitmemDir, ollamaUrl, netlog, stderrSink, extraEnv = {} }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !STRIP.test(k)));
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home, // what Node reads on Windows
    GITMEM_DIR: gitmemDir,
    GITMEM_TIER: "pro",
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    GITMEM_EMBEDDING_PROVIDER: "ollama",
    OLLAMA_URL: ollamaUrl,
    GITMEM_OLLAMA_MODEL: "fake",
    GITMEM_EMBEDDING_DIM: String(DIM),
    GITMEM_PROJECT: PROJECT,
    GITMEM_NETLOG: netlog,
    NODE_OPTIONS: `--import=${pathToFileURL(NETLOG_PRELOAD).href}`,
    NO_COLOR: "1",
    ...extraEnv,
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, cwd: home, stderr: "pipe" });
  transport.stderr?.on("data", (d) => stderrSink.push(d.toString()));
  const client = new Client({ name: "gitmem-blank-venue-driver", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return {
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
      return (r.content || []).map((c) => c.text || "").join("\n");
    },
    close: async () => { try { await client.close(); } catch {} try { await transport.close(); } catch {} },
  };
}
const readNet = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
async function waitQuiet(file, { minMs = 4000, quietMs = 4000, maxMs = 90_000 } = {}) {
  const t0 = Date.now();
  let last = -1, lastChange = Date.now();
  while (Date.now() - t0 < maxMs) {
    const n = readNet(file).length;
    if (n !== last) { last = n; lastChange = Date.now(); }
    if (Date.now() - t0 >= minMs && Date.now() - lastChange >= quietMs) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}
const venueReqs = (reqs) => reqs.filter((r) => r.host === VENUE_HOST);
const sumBytes = (reqs) => venueReqs(reqs).reduce((a, r) => a + (r.bytes || 0), 0);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

// Every venue request from every server process in this run, for the failure check.
const allVenueRequests = [];
const expectedFor = (r) => EXPECTED_FAILURES.find((e) =>
  e.status === r.status && e.path.test(r.path) && (e.method === null || e.method === r.method));
function checkFailures(reqs) {
  const probes = reqs.filter(isCapabilityProbe).map((r) => `${r.method} ${r.path}${r.query} -> ${r.status}`);
  const failures = reqs.filter((r) => r.status >= 400 && /^\/(rest|functions)\/v1\//.test(r.path) && !isCapabilityProbe(r));
  const unexpected = failures.filter((r) => !expectedFor(r))
    .map((r) => `${r.method} ${r.path}${r.query} -> ${r.status}`);
  const expectedSeen = {};
  for (const r of failures) {
    const e = expectedFor(r);
    if (e) expectedSeen[`${e.ticket} ${r.method} ${r.path} ${r.status}`] = (expectedSeen[`${e.ticket} ${r.method} ${r.path} ${r.status}`] || 0) + 1;
  }
  return { unexpected, expected_seen: expectedSeen, capability_probes: probes };
}

// ---------------------------------------------------------------- FLOW (runs 1 & 2)
async function flow() {
  await wipeVenue();
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString();

  // A prior closed session, so there is a "last session" to load.
  const priorSession = "11111111-1111-4111-8111-111111111111";
  await rest("POST", "gitmem_sessions", [{
    id: priorSession, session_title: "Seeded prior session", agent: "cli", project: PROJECT,
    decisions: [], open_threads: [], closing_reflection: { what_worked: "seeded" },
    created_at: iso(3600_000), updated_at: iso(3600_000),
  }]);

  // Learnings with embeddings, so recall has something to find.
  const scars = [
    ["Supabase migrations must be dry-run before push", "Run db push --dry-run and read the plan before applying any migration to a shared database."],
    ["Edge functions are not shipped to customer projects", "Anything under /functions/v1 exists only where someone deployed it; customer Supabase projects have none."],
    ["Service role keys never go in logs", "Redact service role keys from stdout, stderr and CI logs; write them to a mode-600 env file."],
    ["Verify deployment after merge", "Done is not deployed is not verified working: pull on the target, restart, and check it is running."],
    ["Thread counts must agree across surfaces", "session_start and list_threads must read threads from the same source of truth."],
  ];
  await rest("POST", "gitmem_learnings", scars.map(([title, description], i) => ({
    learning_type: "scar", title, description, severity: i < 2 ? "high" : "medium",
    counter_arguments: ["You might think it is fine to skip — but it is not."], project: PROJECT,
    embedding: JSON.stringify(embed(`${title} ${description}`)), is_active: true,
  })));

  // Remote threads (source of truth) — 3 open.
  const remoteThreads = ["Remote thread A: rotate venue credentials", "Remote thread B: document blank-venue setup", "Remote thread C: follow up on per-row delta sync"];
  await rest("POST", "gitmem_threads", remoteThreads.map((text, i) => ({
    thread_id: `t-remote0${i + 1}`, text, status: "active", project: PROJECT,
    source_session: priorSession, last_touched_at: iso(600_000 * (i + 1)),
  })));

  // Local threads.json that DIFFERS from the remote table: 2 local-only threads, none of the remote ones.
  const { home, gitmemDir } = isolatedHome(`${label}-flow`);
  const localThreads = [
    { id: "t-local001", text: "Stale local file: renew the TLS certificate on the staging box", status: "open", created_at: iso(86400_000) },
    { id: "t-local002", text: "Stale local file: benchmark ivfflat recall at ten thousand rows", status: "open", created_at: iso(86400_000) },
  ];
  writeFileSync(join(gitmemDir, "threads.json"), JSON.stringify(localThreads, null, 2));

  // A Claude Code transcript where session_close looks for one (~/.claude/projects/<cwd, every other character than a-z, A-Z, 0-9 as ->).
  // Every real CLI/desktop close finds one, so the driver must too.
  const claudeSessionId = randomUUID();
  for (const cwd of new Set([home, realpathSync(home)])) {
    const dir = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${claudeSessionId}.jsonl`), JSON.stringify({ type: "user", session_id: claudeSessionId, message: { role: "user", content: "hi" } }) + "\n");
  }

  const seeded = {
    remote_threads_open: await count("gitmem_threads", "&status=eq.active"),
    local_threads_json: localThreads.length,
    learnings: await count("gitmem_learnings"),
    sessions: await count("gitmem_sessions"),
  };
  console.log("[driver] seeded:", seeded);

  const ollama = await startFakeOllama();
  const netlog = join(outDir, `netlog-${label}-flow.jsonl`);
  writeFileSync(netlog, "");
  const stderr = [];
  const transcript = [];
  const srv = await startServer({ home, gitmemDir, ollamaUrl: ollama.url, netlog, stderrSink: stderr });
  const step = async (name, args) => {
    const t0 = Date.now();
    let text, error;
    try { text = await srv.call(name, args); } catch (e) { error = String(e); text = ""; }
    transcript.push({ step: name, args, ms: Date.now() - t0, error, text });
    console.log(`[driver] ${name}: ${error ? "ERROR " + error : "ok"} (${Date.now() - t0}ms)`);
    return text;
  };

  await waitQuiet(netlog, { minMs: 3000, quietMs: 3000 });
  const ss = await step("session_start", { project: PROJECT, agent_identity: "cli", force: true });
  const sessionId = (ss.match(UUID) || []).find((u) => u !== priorSession);
  const ssThreadCount = Number((ss.match(/Threads \((\d+)\)/) || [])[1] ?? 0);
  // Same-moment comparison: list_threads immediately after session_start, before anything writes a thread.
  const lt0 = await step("list_threads", { project: PROJECT });
  const lt0Open = Number((lt0.match(/(\d+) open/) || [])[1] ?? -1);

  const rc = await step("recall", { plan: "Supabase migrations must be dry-run before push; verify deployment after merge, pull on the target, restart", project: PROJECT, match_count: 3 });
  // recall prints short ids ("id:448fede2"); resolve them to full UUIDs from the venue.
  const allIds = await rest("GET", "gitmem_learnings?select=id", undefined, { Prefer: "" }).then((r) => r.json());
  const shortIds = [...new Set([...rc.matchAll(/id:([0-9a-f]{8})\b/g)].map((m) => m[1]))];
  const scarIds = shortIds.map((s) => allIds.find((r) => r.id.startsWith(s))?.id).filter(Boolean);

  const cs = await step("confirm_scars", {
    confirmations: scarIds.map((id, i) => ({
      scar_id: id,
      decision: i === 0 ? "APPLYING" : "N_A",
      evidence: i === 0
        ? "Ran the dry-run first and read the migration plan before applying it to the blank venue project."
        : "This scar concerns a different failure mode than the blank-venue verification being run here.",
      relevance: i === 0 ? "high" : "low",
    })),
  });

  // Sub-agent observations: persisted with the session at close.
  await step("absorb_observations", {
    task_id: "VENUE-1",
    observations: [{ source: "Sub-Agent: venue driver", text: "Driver observation for session persistence", severity: "info" }],
  });

  const ct = await step("create_thread", { text: `Driver-created thread (${label}) ${new Date(now).toISOString()}` });
  const lt = await step("list_threads", { project: PROJECT });
  const ltOpen = Number((lt.match(/(\d+) open/) || [])[1] ?? -1);

  // GIT-101: resolve a second driver thread; the durable store must record it
  // and the response must not claim a local-only resolve as done.
  const ct2 = await step("create_thread", { text: `Close out the quarterly vendor audit checklist (${label})`, allow_duplicate: true });
  const resolveId = (ct2.match(/\bt-[0-9a-f]{8}\b/) || [])[0] ?? null;
  const rt = resolveId ? await step("resolve_thread", { thread_id: resolveId, resolution_note: "venue driver" }) : "";
  const resolvedRow = resolveId
    ? await rest("GET", `gitmem_threads?select=status,resolved_by_session&thread_id=eq.${resolveId}`, undefined, { Prefer: "" }).then((r) => r.json())
    : [];
  const resolveDurable = !!resolveId && /Thread resolved/.test(rt) && !/LOCALLY ONLY/.test(rt)
    && resolvedRow[0]?.status === "resolved";

  // GIT-99: a standard close with no payload file and no inline reflection
  // names the absolute path this server reads, instead of "requires N answers".
  // GIT-122: the payload lives in the closing session's own folder.
  // The answer is JSON, where a Windows path has its backslashes doubled.
  const expectedPayloadPath = JSON.stringify(join(gitmemDir, "sessions", sessionId, "closing-payload.json")).slice(1, -1);
  const scNoPayload = await step("session_close", { session_id: sessionId, close_type: "standard" });
  const missingPayloadNamed = scNoPayload.includes(`closing-payload.json not found at ${expectedPayloadPath}`)
    && !/requires closing_reflection|requires task_completion/.test(scNoPayload);

  const sc = await step("session_close", {
    session_id: sessionId, close_type: "standard", human_corrections: "none",
    closing_reflection: {
      what_broke: "nothing (driver)", what_took_longer: "n/a", do_differently: "n/a", what_worked: "driver",
      wrong_assumption: "n/a", scars_applied: [], institutional_memory_items: "n/a",
      collaborative_dynamic: "n/a", rapport_notes: "n/a",
    },
  });
  await waitQuiet(netlog, { minMs: 2000, quietMs: 3000 });
  const health = await step("health", { failure_limit: 20 });

  // GIT-119: archive_learning by id prefix sent id=like.<prefix>% against a
  // uuid column (42883), and a full UUID that matched no row still reported
  // "Archived". The row below is inserted after the server loaded its index,
  // so the prefix must be resolved by the store (UUID range), not locally.
  const archiveRowId = randomUUID();
  await rest("POST", "gitmem_learnings", [{
    id: archiveRowId, learning_type: "scar", title: `Driver archive target (${label})`,
    description: "Inserted after startup so archive_learning resolves its prefix from the store.",
    severity: "low", counter_arguments: ["You might think it is permanent — but it is archived here."],
    project: PROJECT, is_active: true,
  }]);
  const archivePrefix = archiveRowId.slice(0, 8);
  const ap = await step("archive_learning", { id: archivePrefix, reason: "venue driver (GIT-119)" });
  const archivedRow = await rest("GET", `gitmem_learnings?select=is_active&id=eq.${archiveRowId}`, undefined, { Prefer: "" }).then((r) => r.json());
  const archivePrefixDurable = /Archived learning/.test(ap) && archivedRow[0]?.is_active === false;
  const ghostId = "00000000-0000-4000-8000-00000000d119";
  const ag = await step("archive_learning", { id: ghostId, reason: "venue driver (GIT-119)" });
  const archiveGhostHonest = !/Archived learning/.test(ag) && /nothing was archived|not found|No learning/i.test(ag);

  // GIT-102: every WARN on the close names a subsystem and cause and says
  // whether the session content was stored; health reports the write-path verdict.
  const closeWarns = sc.replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter((l) => /^WARN /.test(l));
  const closeWarnsSelfDescribing = closeWarns.every((l) => /^WARN .+: \d+ of \d+ writes? failed — .+ · session content (stored OK|NOT stored)/.test(l));
  const healthHasWritePath = /^Write path: /m.test(health);
  // GIT-105: thread triples land, and their source_id is a real thread row id.
  const threadTriples = await rest("GET", "knowledge_triples?select=predicate,source_id&source_type=eq.thread", undefined, { Prefer: "" }).then((r) => r.json());
  const threadRowIds = new Set((await rest("GET", "gitmem_threads?select=id", undefined, { Prefer: "" }).then((r) => r.json())).map((t) => t.id));
  const threadTriplesLinked = threadTriples.length > 0 && threadTriples.every((t) => threadRowIds.has(t.source_id));

  // Did the close land? Is relevance readable from the store (GIT-109)?
  const closedRows = sessionId
    ? await rest("GET", `gitmem_sessions?select=id,closing_reflection&id=eq.${sessionId}`, undefined, { Prefer: "" }).then((r) => r.json())
    : [];
  const metricRows = sessionId
    // recall rows carry the session in metadata.session_id (GIT-109), others in the column
    ? await rest("GET", `gitmem_query_metrics?select=tool_name,metadata&or=(session_id.eq.${sessionId},metadata->>session_id.eq.${sessionId})`, undefined, { Prefer: "" }).then((r) => r.json())
    : [];
  const relevanceRows = metricRows.filter((m) => m.metadata && (m.metadata.memory_relevance || m.metadata.memories_applied));
  const relevance = relevanceRows.map((m) => ({ tool: m.tool_name, memories_applied: m.metadata.memories_applied, memory_relevance: m.metadata.memory_relevance }));
  await waitQuiet(netlog, { minMs: 1000, quietMs: 2000 });
  await srv.close();

  // GIT-114: recall served by the store, not the local index. (1) Forced with
  // GITMEM_SEARCH_MODE=remote. (2) A fresh server asked before its index has
  // loaded — the cold-start path every customer hits first. Both must return a
  // seeded scar; the store must answer the RPC (a 404 fails the run below).
  const recallProbe = async (tag, extraEnv) => {
    const h = isolatedHome(`${label}-${tag}`);
    const probeLog = join(outDir, `netlog-${label}-${tag}.jsonl`);
    writeFileSync(probeLog, "");
    const errs = [];
    const p = await startServer({ home: h.home, gitmemDir: h.gitmemDir, ollamaUrl: ollama.url, netlog: probeLog, stderrSink: errs, extraEnv });
    let text = "";
    try {
      text = await p.call("recall", { plan: "Supabase migrations must be dry-run before push", project: PROJECT, match_count: 3 });
    } catch (e) { text = `ERROR ${e}`; }
    await p.close();
    allVenueRequests.push(...venueReqs(readNet(probeLog)));
    const errText = errs.join("");
    return {
      found_seeded_scar: /Supabase migrations must be dry-run/.test(text),
      used_store_rpc: venueReqs(readNet(probeLog)).some((r) => r.path.includes("/rpc/") && r.status < 300),
      fell_back_from_local: /Local cache not ready/.test(errText),
      text: text.slice(0, 300),
    };
  };
  const recallRemote = await recallProbe("recall-remote", { GITMEM_SEARCH_MODE: "remote" });
  const recallCold = await recallProbe("recall-cold", {});
  // GIT-117: a close whose thread write the store rejects. A thread naming a
  // session the store has never seen violates the source_session FK (23503).
  // The close must say PARTIAL and name it, keep it in threads.json marked
  // sync_pending, and the next session_start must carry it forward.
  const threadSyncProbe = async () => {
    const h = isolatedHome(`${label}-threadsync`);
    const probeLog = join(outDir, `netlog-${label}-threadsync.jsonl`);
    writeFileSync(probeLog, "");
    const badId = `t-fk${randomUUID().slice(0, 6)}`;
    const errs1 = [];
    const p1 = await startServer({ home: h.home, gitmemDir: h.gitmemDir, ollamaUrl: ollama.url, netlog: probeLog, stderrSink: errs1 });
    const ss1 = await p1.call("session_start", { project: PROJECT, agent_identity: "cli", force: true });
    const sid1 = (ss1.match(UUID) || [])[0];
    await waitQuiet(probeLog, { minMs: 1500, quietMs: 2000 });
    const close = await p1.call("session_close", {
      session_id: sid1, close_type: "standard", human_corrections: "none",
      open_threads: [{ id: badId, text: `Thread whose write the store rejects (${label})`, status: "open",
        created_at: new Date().toISOString(), source_session: randomUUID() }],
      closing_reflection: {
        what_broke: "n/a", what_took_longer: "n/a", do_differently: "n/a", what_worked: "n/a",
        wrong_assumption: "n/a", scars_applied: [], institutional_memory_items: "n/a",
        collaborative_dynamic: "n/a", rapport_notes: "n/a",
      },
    });
    await p1.close();
    const threadsFile = join(h.gitmemDir, "threads.json");
    const local = existsSync(threadsFile) ? JSON.parse(readFileSync(threadsFile, "utf8")) : [];
    const localEntry = local.find((t) => t.id === badId);
    const inStore = await rest("GET", `gitmem_threads?select=id&thread_id=eq.${badId}`, undefined, { Prefer: "" }).then((r) => r.json());
    const errs2 = [];
    const p2 = await startServer({ home: h.home, gitmemDir: h.gitmemDir, ollamaUrl: ollama.url, netlog: probeLog, stderrSink: errs2 });
    await p2.call("session_start", { project: PROJECT, agent_identity: "cli" });
    await p2.close();
    allVenueRequests.push(...venueReqs(readNet(probeLog)).filter((r) => !(r.method === "POST" && /gitmem_threads$/.test(r.path) && r.status === 409)));
    const after = existsSync(threadsFile) ? JSON.parse(readFileSync(threadsFile, "utf8")) : [];
    writeFileSync(join(outDir, `stderr-${label}-threadsync-restart.log`), errs2.join(""));
    writeFileSync(join(outDir, `threads-${label}-threadsync-after.json`), JSON.stringify(after, null, 2));
    const plain = close.replace(/\x1b\[[0-9;]*m/g, "");
    return {
      bad_thread: badId,
      store_rejected_it: inStore.length === 0,
      close_says_partial: /close · PARTIAL/.test(plain) && plain.includes(badId),
      kept_locally_pending: !!localEntry && localEntry.sync_pending === true,
      carried_into_next_session: after.some((t) => t.id === badId) &&
        errs2.join("").split("\n").some((l) => l.includes("Carrying forward") && l.includes(badId)),
      close_head: plain.split("\n").slice(0, 2).join(" | "),
    };
  };
  const threadSync = await threadSyncProbe();
  // GIT-118: the store fails the index READS while writes still land. A
  // forwarding proxy in front of the venue fails GET gitmem_learnings… on
  // demand. create_learning must save and say its index refresh failed; a
  // recall right after must still find the seeded scars (index kept).
  const reloadFailureProbe = async () => {
    let failIndexReads = false;
    const proxy = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (failIndexReads && req.method === "GET" && /^\/rest\/v1\/gitmem_learnings(\?|$)/.test(req.url)) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"message":"injected by the venue driver (GIT-118)"}');
        return;
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "connection", "content-length", "accept-encoding"].includes(k)));
      const upstream = await fetch(`${SUPABASE_URL}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
      const body = Buffer.from(await upstream.arrayBuffer());
      const out = {};
      upstream.headers.forEach((v, k) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v; });
      res.writeHead(upstream.status, out);
      res.end(body);
    });
    await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
    const h = isolatedHome(`${label}-reload`);
    const probeLog = join(outDir, `netlog-${label}-reload.jsonl`);
    writeFileSync(probeLog, "");
    const errs = [];
    const p = await startServer({ home: h.home, gitmemDir: h.gitmemDir, ollamaUrl: ollama.url, netlog: probeLog, stderrSink: errs,
      extraEnv: { SUPABASE_URL: `http://127.0.0.1:${proxy.address().port}`, GITMEM_SEARCH_MODE: "local" } });
    await p.call("session_start", { project: PROJECT, agent_identity: "cli", force: true });
    for (let i = 0; i < 60 && !/GitMem initialized: [1-9]\d* scars/.test(errs.join("")); i++) await new Promise((r) => setTimeout(r, 500));
    failIndexReads = true;
    const created = await p.call("create_learning", { learning_type: "win", title: `Reload probe win (${label}) ${randomUUID().slice(0, 8)}`, description: "written while the index reads fail", project: PROJECT });
    // Let any background reload the write started finish before the next
    // prompt's recall (1.11.0 did not await it; a user's next prompt comes later).
    await waitQuiet(probeLog, { minMs: 3000, quietMs: 2500 });
    const recall = await p.call("recall", { plan: "Supabase migrations must be dry-run before push", project: PROJECT, match_count: 3 });
    failIndexReads = false;
    await p.close();
    proxy.close();
    writeFileSync(join(outDir, `stderr-${label}-reload.log`), errs.join(""));
    return {
      learning_saved: /Created win/.test(created),
      create_says_not_refreshed: /Recall index NOT refreshed/.test(created),
      recall_still_finds_seeded_scar: /Supabase migrations must be dry-run/.test(recall),
      create_head: created.split("\n").slice(0, 3).join(" | ").slice(0, 240),
    };
  };
  const reloadFailure = await reloadFailureProbe();
  ollama.close();

  const reqs = readNet(netlog);
  const vr = venueReqs(reqs);
  allVenueRequests.push(...vr);
  const errText = stderr.join("");
  const failed = [...health.matchAll(/\((\d+) failed\)/g)].reduce((a, m) => a + Number(m[1]), 0);
  const summary = {
    label, mode, venue: SUPABASE_URL, seeded, session_id: sessionId,
    session_start_thread_count: ssThreadCount,
    list_threads_open_right_after_session_start: lt0Open,
    list_threads_open_after_create_thread: ltOpen,
    thread_counts_match: ssThreadCount === lt0Open,
    session_start_matches_local_file: ssThreadCount === seeded.local_threads_json,
    recall_scar_ids: scarIds.length,
    remote_threads_after: await count("gitmem_threads"),
    remote_sessions_after: await count("gitmem_sessions"),
    remote_scar_usage_after: await count("gitmem_scar_usage"),
    session_close_persisted: closedRows.length === 1 && closedRows[0].closing_reflection != null,
    recall_remote: recallRemote,
    recall_cold: recallCold,
    thread_sync: threadSync,
    reload_failure: reloadFailure,
    missing_payload_named: missingPayloadNamed,
    resolve_thread_durable: resolveDurable,
    archive_prefix_durable: archivePrefixDurable,
    archive_prefix_text: ap.slice(0, 300),
    archive_ghost_honest: archiveGhostHonest,
    archive_ghost_text: ag.slice(0, 300),
    close_warns: closeWarns,
    close_warns_self_describing: closeWarnsSelfDescribing,
    health_has_write_path: healthHasWritePath,
    thread_triples: threadTriples.length,
    thread_triples_linked: threadTriplesLinked,
    // GIT-107: the driver creates no stranded store; its GITMEM_DIR lives under
    // $TMPDIR, i.e. /var/... vs /private/var/... on macOS.
    false_stranded_notice: /NOT being read/.test(ss),
    relevance_readable: relevance.some((r) => scarIds.some((id) => (r.memories_applied || []).includes(id) && r.memory_relevance?.[id])),
    relevance,
    health_failed_total: failed,
    health_text: health,
    functions_v1_requests: vr.filter((r) => r.path.startsWith("/functions/v1/")).map((r) => `${r.method} ${r.path} -> ${r.status}`),
    rest_requests: vr.length,
    non_2xx_venue: vr.filter((r) => r.status < 200 || r.status >= 300).map((r) => `${r.method} ${r.path}${r.query} -> ${r.status}`),
    stderr_has_mcp_404: /MCP HTTP error: 404/.test(errText),
    stderr_has_failed_last_session: /\[session_start\] Failed to load last session/.test(errText),
    stderr_error_lines: errText.split("\n").filter((l) => /error|fail|warn/i.test(l)).slice(0, 60),
    embed_calls: ollama.calls(),
    tool_errors: transcript.filter((s) => s.error || /^\{"error"/.test(s.text)).map((s) => `${s.step}: ${s.error || s.text.slice(0, 200)}`),
  };
  writeFileSync(join(outDir, `stderr-${label}-flow.log`), errText);
  writeFileSync(join(outDir, `transcript-${label}-flow.json`), JSON.stringify(transcript, null, 2));
  writeFileSync(join(outDir, `summary-${label}-flow.json`), JSON.stringify(summary, null, 2));
  return summary;
}

// ---------------------------------------------------------------- EGRESS (run 3)
async function egress() {
  await wipeVenue();
  const rows = [];
  for (let i = 0; i < seedRows; i++) {
    const title = `Egress learning ${i}: ${["deploy", "migration", "cache", "thread", "session"][i % 5]} behaviour ${i}`;
    rows.push({
      learning_type: ["scar", "pattern", "win"][i % 3], title,
      description: `Seeded learning ${i} for the GIT-98 egress measurement. `.repeat(3),
      severity: "medium", project: PROJECT, is_active: true,
      embedding: JSON.stringify(embed(title)),
    });
  }
  for (let i = 0; i < rows.length; i += 50) await rest("POST", "gitmem_learnings", rows.slice(i, i + 50));
  console.log(`[driver] seeded learnings: ${await count("gitmem_learnings")}`);
  // --usage N: give N learnings >=3 recent gitmem_scar_usage rows each, the threshold at which
  // refresh_scar_behavioral_scores() rewrites them (and bumps updated_at). A real Pro store with
  // usage history looks like this; a store where usage never lands looks like --usage 0.
  const usageScars = Number(arg("usage", "0"));
  if (usageScars > 0) {
    const ids = await rest("GET", `gitmem_learnings?select=id&learning_type=eq.scar&limit=${usageScars}`, undefined, { Prefer: "" }).then((r) => r.json());
    const surfaced = new Date(Date.now() - 86400_000).toISOString();
    await rest("POST", "gitmem_scar_usage", ids.flatMap(({ id }) => [0, 1, 2].map((k) => ({
      scar_id: id, agent: "cli", reference_type: k === 0 ? "none" : "acknowledged", surfaced_at: surfaced,
    }))));
    console.log(`[driver] seeded gitmem_scar_usage: ${await count("gitmem_scar_usage")} rows over ${ids.length} scars`);
  }

  const { home, gitmemDir } = isolatedHome(`${label}-egress`); // shared across all starts: the disk cache must persist
  const ollama = await startFakeOllama();
  const starts = [];
  const run = async (name, { sessionStart = false } = {}) => {
    const netlog = join(outDir, `netlog-${label}-${name}.jsonl`);
    writeFileSync(netlog, "");
    const stderr = [];
    const srv = await startServer({ home, gitmemDir, ollamaUrl: ollama.url, netlog, stderrSink: stderr });
    await waitQuiet(netlog);
    const startupBytes = sumBytes(readNet(netlog));
    const startupReqs = venueReqs(readNet(netlog)).length;
    if (sessionStart) {
      await srv.call("session_start", { project: PROJECT, agent_identity: "cli", force: true });
      await waitQuiet(netlog, { minMs: 2000 });
    }
    await srv.close();
    const reqs = venueReqs(readNet(netlog));
    allVenueRequests.push(...reqs);
    const errText = stderr.join("");
    writeFileSync(join(outDir, `stderr-${label}-${name}.log`), errText);
    const s = {
      start: name,
      startup_bytes: startupBytes,
      startup_requests: startupReqs,
      total_bytes: sumBytes(reqs),
      total_requests: reqs.length,
      largest: [...reqs].sort((a, b) => b.bytes - a.bytes).slice(0, 4).map((r) => `${r.method} ${r.path}${r.query.slice(0, 80)} ${r.status} ${r.bytes}B${r.encoding ? " (" + r.encoding + ")" : ""}`),
      cache_log: errText.split("\n").filter((l) => /Vector cache|Loaded \d+ learnings|bulk download|Loading ALL/.test(l)),
    };
    starts.push(s);
    console.log(`[driver] ${name}: startup ${startupBytes} B / ${startupReqs} req; total ${s.total_bytes} B / ${s.total_requests} req`);
    return s;
  };
  // Which learnings did a session_start rewrite? (refresh_scar_behavioral_scores bumps updated_at)
  const maxUpdated = () => rest("GET", "gitmem_learnings?select=updated_at&order=updated_at.desc&limit=1", undefined, { Prefer: "" })
    .then((r) => r.json()).then((rows) => rows[0]?.updated_at ?? null);
  const changedSince = (ts) => rest("GET", `gitmem_learnings?select=id,title,decay_multiplier,updated_at&updated_at=gt.${encodeURIComponent(ts)}&order=updated_at.desc`, undefined, { Prefer: "" })
    .then((r) => r.json());
  const rounds = [];
  await run("start1-cold");
  await run("start2-warm");
  for (const round of [1, 2]) {
    const before = await maxUpdated();
    await run(`start${round * 2 + 1}-with-session_start-${round}`, { sessionStart: true });
    const changed = await changedSince(before);
    rounds.push({
      round,
      max_updated_at_before: before,
      max_updated_at_after: await maxUpdated(),
      rows_rewritten: changed.map((r) => ({ id: r.id.slice(0, 8), title: r.title.slice(0, 40), decay_multiplier: r.decay_multiplier })),
    });
    await run(`start${round * 2 + 2}-after-session_start-${round}`);
  }
  ollama.close();
  const summary = { label, mode, venue: SUPABASE_URL, seeded_learnings: seedRows, rounds, starts };
  writeFileSync(join(outDir, `summary-${label}-egress.json`), JSON.stringify(summary, null, 2));
  return summary;
}

// ---------------------------------------------------------------- PROJECTS (GIT-86)
async function projects() {
  await wipeVenue();
  const X = `${PROJECT}-x`, Y = `${PROJECT}-y`;
  const { home, gitmemDir } = isolatedHome(`${label}-projects`);
  const ollama = await startFakeOllama();
  const netlog = join(outDir, `netlog-${label}-projects.jsonl`);
  writeFileSync(netlog, "");
  const stderr = [];
  // GIT-144: GITMEM_PROJECT counts as naming a project, and one step names none.
  const srv = await startServer({ home, gitmemDir, ollamaUrl: ollama.url, netlog, stderrSink: stderr, extraEnv: { GITMEM_PROJECT: "" } });
  await waitQuiet(netlog, { minMs: 2000 });

  const steps = [];
  const start = async (name, args) => {
    const text = await srv.call("session_start", { agent_identity: "desktop", ...args });
    const id = (text.match(UUID) || [])[0] ?? null;
    const step = { name, args, session_id: id, resumed: /\bresumed\b/.test(text.split("\n")[0]),
      names_project: (text.match(/Resumed project: (\S+)/) || [])[1] ?? null };
    steps.push(step);
    console.log(`[driver] ${name}: ${id?.slice(0, 8)} resumed=${step.resumed}${step.names_project ? ` names=${step.names_project}` : ""}`);
    await waitQuiet(netlog, { minMs: 1500, quietMs: 2000 });
    return step;
  };
  const x1 = await start("X", { project: X });
  const y1 = await start("Y while X open", { project: Y });
  const x2 = await start("X again", { project: X });
  const bare = await start("no project", {});
  const xf = await start("X force (Y in memory)", { project: X, force: true });
  // GIT-103: two chats of one project, as the desktop app sends them.
  const c1 = await start("X chat 1", { project: X, chat_id: "venue-chat-1" });
  const c2 = await start("X chat 2", { project: X, chat_id: "venue-chat-2" });
  const c1again = await start("X chat 1 again", { project: X, chat_id: "venue-chat-1" });
  await srv.close();
  ollama.close();
  allVenueRequests.push(...venueReqs(readNet(netlog)));
  writeFileSync(join(outDir, `stderr-${label}-projects.log`), stderr.join(""));

  const rows = await rest("GET", `gitmem_sessions?select=id,project,close_compliance&id=in.(${[x1, y1, xf, c1, c2].map((s) => s.session_id).join(",")})`, undefined, { Prefer: "" }).then((r) => r.json());
  const row = (id) => rows.find((r) => r.id === id);
  const superseded = (id) => row(id)?.close_compliance?.close_type === "superseded";
  const registry = JSON.parse(readFileSync(join(gitmemDir, "active-sessions.json"), "utf8")).sessions;
  const dirExists = (id) => existsSync(join(gitmemDir, "sessions", id, "session.json"));

  const checks = {
    "Y is a new session, not X resumed": y1.session_id !== x1.session_id && !y1.resumed,
    "X row stored under X": row(x1.session_id)?.project === X,
    "Y row stored under Y": row(y1.session_id)?.project === Y,
    "X again resumes X": x2.session_id === x1.session_id && x2.resumed,
    "no project resumes the most recent session (Y)": bare.session_id === y1.session_id && bare.resumed,
    "no project names the resumed project": bare.names_project === Y,
    "X force is a new session": xf.session_id !== x1.session_id && xf.session_id !== y1.session_id && !xf.resumed,
    "Y never superseded by an X call": !superseded(y1.session_id),
    "X superseded only by the same-project force": superseded(x1.session_id) && row(x1.session_id)?.close_compliance?.superseded_by === xf.session_id,
    "Y still registered and on disk": registry.some((e) => e.session_id === y1.session_id && e.project === Y) && dirExists(y1.session_id),
    "two chats of one project have a session each": new Set([xf, c1, c2].map((s) => s.session_id)).size === 3 && !c1.resumed && !c2.resumed,
    "a chat gets its own session back": c1again.session_id === c1.session_id && c1again.resumed,
    "no chat supersedes another's session": [xf, c1, c2].every((s) => row(s.session_id)?.project === X && !superseded(s.session_id)),
    "no cross-project override on stderr": !/Project override on resume/.test(stderr.join("")),
  };
  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  const summary = { label, mode, venue: SUPABASE_URL, steps, rows, registry, checks, failed };
  writeFileSync(join(outDir, `summary-${label}-projects.json`), JSON.stringify(summary, null, 2));
  return summary;
}

const result = mode === "flow" ? await flow() : mode === "projects" ? await projects() : await egress();
const failureCheck = checkFailures(allVenueRequests);
// Invariants the edge-function removal (GIT-97) guarantees, whatever the status code.
const edgeCalls = allVenueRequests.filter((r) => r.path.startsWith("/functions/v1/"))
  .map((r) => `${r.method} ${r.path} -> ${r.status}`);
if (edgeCalls.length) failureCheck.unexpected.push(...edgeCalls.map((c) => `edge function called (GIT-97): ${c}`));
if (mode === "flow" && !result.resolve_thread_durable) {
  failureCheck.unexpected.push("resolve_thread did not land durably in gitmem_threads, or claimed it did not (GIT-101)");
}
if (mode === "flow" && !result.archive_prefix_durable) {
  failureCheck.unexpected.push(`archive_learning by id prefix did not archive the row (GIT-119): ${result.archive_prefix_text}`);
}
if (mode === "flow" && !result.archive_ghost_honest) {
  failureCheck.unexpected.push(`archive_learning of a nonexistent id claimed success (GIT-119): ${result.archive_ghost_text}`);
}
if (mode === "flow" && !result.missing_payload_named) {
  failureCheck.unexpected.push("session_close without a payload did not name the absolute closing-payload.json path (GIT-99)");
}
// GIT-98 per-row delta: after the cold start, a changed store costs the changed
// rows, never the whole index again.
if (mode === "egress") {
  for (const st of result.starts.slice(1)) {
    if (st.cache_log.some((l) => /Loading ALL learnings/.test(l))) {
      failureCheck.unexpected.push(`full index download after the cold start (GIT-98): ${st.start}, ${st.total_bytes} B`);
    }
  }
}
if (mode === "flow" && !result.close_warns_self_describing) {
  failureCheck.unexpected.push(`session_close WARN is not self-describing (GIT-102): ${result.close_warns.join(" | ")}`);
}
if (mode === "flow" && !result.health_has_write_path) {
  failureCheck.unexpected.push("health does not report the write-path verdict (GIT-102)");
}
if (mode === "flow" && !result.thread_triples_linked) {
  failureCheck.unexpected.push(`thread triples missing or not linked to a gitmem_threads row (GIT-105): ${result.thread_triples} found`);
}
if (mode === "flow" && result.false_stranded_notice) {
  failureCheck.unexpected.push("session_start reported the store it reads as 'NOT being read' (GIT-107)");
}
if (mode === "flow" && !(result.recall_remote.found_seeded_scar && result.recall_remote.used_store_rpc)) {
  failureCheck.unexpected.push(`recall with GITMEM_SEARCH_MODE=remote did not return a seeded scar from the store (GIT-114): ${result.recall_remote.text}`);
}
if (mode === "flow" && !result.recall_cold.found_seeded_scar) {
  failureCheck.unexpected.push(`cold-start recall returned no seeded scar (GIT-114): ${result.recall_cold.text}`);
}
if (mode === "flow") {
  const t = result.thread_sync;
  if (!t.store_rejected_it) failureCheck.unexpected.push(`thread-sync probe: the store accepted ${t.bad_thread}; the probe did not exercise a failed write (GIT-117)`);
  else if (!(t.close_says_partial && t.kept_locally_pending && t.carried_into_next_session)) {
    failureCheck.unexpected.push(`a rejected thread write was not reported PARTIAL / kept pending / carried forward (GIT-117): ${JSON.stringify(t)}`);
  }
}
if (mode === "flow") {
  const r = result.reload_failure;
  if (!(r.learning_saved && r.create_says_not_refreshed && r.recall_still_finds_seeded_scar)) {
    failureCheck.unexpected.push(`a failed index reload was hidden or emptied recall (GIT-118): ${JSON.stringify(r)}`);
  }
}
if (mode === "flow" && !result.session_close_persisted) {
  failureCheck.unexpected.push(`session_close did not persist session ${result.session_id} (closing_reflection missing)`);
}
if (mode === "flow" && result.recall_scar_ids > 0 && !result.relevance_readable) {
  failureCheck.unexpected.push("confirm_scars relevance is not readable from gitmem_query_metrics.metadata (GIT-109)");
}
if (mode === "flow" && !result.thread_counts_match) {
  failureCheck.unexpected.push(
    `thread panel mismatch (GIT-97): session_start ${result.session_start_thread_count} != list_threads ${result.list_threads_open_right_after_session_start}`
  );
}
if (mode === "projects") failureCheck.unexpected.push(...result.failed.map((f) => `cross-project resume (GIT-86): ${f}`));
writeFileSync(join(outDir, `failure-check-${label}-${mode}.json`), JSON.stringify(failureCheck, null, 2));
console.log(JSON.stringify({ ...result, health_text: undefined, stderr_error_lines: undefined, failure_check: failureCheck }, null, 2));
if (failureCheck.unexpected.length > 0) {
  console.error(`[driver] FAIL: ${failureCheck.unexpected.length} unexpected venue failure(s) — not on EXPECTED_FAILURES:`);
  for (const u of failureCheck.unexpected) console.error(`  ${u}`);
  process.exit(1);
}
console.error(`[driver] PASS: no unexpected venue failures (${Object.keys(failureCheck.expected_seen).length} known kinds seen)`);
process.exit(0);
