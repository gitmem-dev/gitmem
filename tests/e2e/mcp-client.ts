/**
 * MCP Test Client Helper
 *
 * Spawns gitmem-mcp server as a child process and connects via MCP SDK.
 * This tests through the actual MCP protocol, catching issues that
 * direct function imports would miss (like the action/plan parameter bug).
 *
 * Reference: Scar 61d4dab8 - "Test From Consumer's Perspective"
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, type ChildProcess } from "child_process";
import { assertSandboxedStore } from "../helpers/e2e-store-guard.js";
import { join } from "path";

/**
 * MCP client wrapper with cleanup
 */
export interface McpTestClient {
  client: Client;
  transport: StdioClientTransport;
  process: ChildProcess;
  cleanup: () => Promise<void>;
}

/**
 * Tool call result from MCP
 */
export interface ToolCallResult {
  content: Array<{
    type: string;
    text?: string;
  }>;
  isError?: boolean;
}

/**
 * Create an MCP client connected to gitmem-mcp server
 *
 * @param env - Environment variables to pass to the server
 * @returns MCP client wrapper with cleanup function
 */
export async function createMcpClient(
  env: Record<string, string> = {},
  options: { cwd?: string } = {}
): Promise<McpTestClient> {
  // Path to the built server
  const serverPath = join(__dirname, "../../dist/index.js");

  // Merge with process env, allowing overrides
  const serverEnv = {
    ...process.env,
    ...env,
    // Disable colors for cleaner output
    NO_COLOR: "1",
    // Ensure we're in test mode
    NODE_ENV: "test",
  };

  // GIT-123: never start a server whose store is the developer's own ~/.gitmem
  assertSandboxedStore("node", [serverPath], serverEnv);

  // Create transport that spawns the server
  const transport = new StdioClientTransport({
    command: "node",
    args: [serverPath],
    env: serverEnv,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });

  // Track the spawned process for cleanup
  let serverProcess: ChildProcess | null = null;

  // Create MCP client
  const client = new Client(
    {
      name: "gitmem-e2e-test-client",
      version: "1.0.0",
    },
    {
      capabilities: {},
    }
  );

  // Connect client to transport
  await client.connect(transport);

  // Cleanup function
  const cleanup = async () => {
    try {
      await client.close();
    } catch {
      // Ignore close errors
    }

    try {
      await transport.close();
    } catch {
      // Ignore transport close errors
    }
  };

  return {
    client,
    transport,
    process: serverProcess!,
    cleanup,
  };
}

/**
 * Call an MCP tool and return the result
 */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolCallResult> {
  const result = await client.callTool({
    name,
    arguments: args,
  });

  return result as ToolCallResult;
}

/**
 * List available tools from the MCP server
 */
export async function listTools(
  client: Client
): Promise<Array<{ name: string; description?: string }>> {
  const result = await client.listTools();
  return result.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
  }));
}

/**
 * Parse tool result text as JSON
 */
export function parseToolResult<T = unknown>(result: ToolCallResult): T {
  const textContent = result.content.find((c) => c.type === "text");
  if (!textContent?.text) {
    throw new Error("No text content in tool result");
  }

  // Handle markdown code blocks
  let text = textContent.text;
  if (text.startsWith("```json")) {
    text = text.slice(7);
  }
  if (text.startsWith("```")) {
    text = text.slice(3);
  }
  if (text.endsWith("```")) {
    text = text.slice(0, -3);
  }

  // GIT-74/R16a: tools that return a `display` field respond with the rendered
  // display text and NO machine-data blob (server.ts: "No separate machine-data
  // blob: it bloats the response and causes CLI auto-collapse"). Calling this
  // on such a tool used to surface as a bare `SyntaxError: Unexpected token '('`
  // — a stack trace where a diagnosis belongs. Say what the contract is instead.
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    throw new Error(
      "parseToolResult: this tool returned display text, not JSON. Tools with a " +
        "`display` field respond with rendered text only — assert over " +
        "getToolResultText(), or verify the stored row directly. " +
        `Got: ${trimmed.slice(0, 60)}…`
    );
  }

  return JSON.parse(trimmed) as T;
}

/**
 * Read a session row straight from the store.
 *
 * Sibling of queryThreadRow, and the honest replacement for asserting Supabase
 * connectivity from a response body: since GIT-74 the response is display text,
 * so "did session_start reach Supabase" is answered by the row it wrote, not by
 * a performance object the tool no longer returns.
 */
export async function querySessionRow(
  sessionId: string,
  config: { url: string; key: string; tablePrefix?: string }
): Promise<Record<string, unknown> | null> {
  const table = `${config.tablePrefix ?? "orchestra_"}sessions`;
  const endpoint = `${config.url}/rest/v1/${table}?id=eq.${encodeURIComponent(sessionId)}&select=id,agent,project`;

  const response = await fetch(endpoint, {
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
    },
  });

  if (!response.ok) {
    throw new Error(
      `Row query failed (${response.status} ${response.statusText}) — store unreachable, NOT proof of absence`
    );
  }

  const rows = (await response.json()) as Record<string, unknown>[];
  return rows.length > 0 ? rows[0] : null;
}

/**
 * Extract plain text from tool result
 */
export function getToolResultText(result: ToolCallResult): string {
  const textContent = result.content.find((c) => c.type === "text");
  return textContent?.text || "";
}

/**
 * Check if tool result indicates an error
 */
export function isToolError(result: ToolCallResult): boolean {
  if (result.isError) return true;

  const text = getToolResultText(result).toLowerCase();
  return text.includes("error:") || text.includes("failed:");
}

/**
 * Wait for a condition with timeout
 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 100
): Promise<void> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Timeout waiting for condition after ${timeoutMs}ms`);
}

/**
 * Create a test environment with specific tier configuration
 */
export function createTierEnv(tier: "free" | "pro" | "dev"): Record<string, string> {
  switch (tier) {
    case "free":
      // No Supabase configuration
      return {
        SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        GITMEM_TIER: "free",
      };

    case "pro":
      // Pro tier with Supabase (actual values would come from test setup)
      return {
        GITMEM_TIER: "pro",
        // SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY set by test
      };

    case "dev":
      // Dev tier with full features
      return {
        GITMEM_TIER: "dev",
        GITMEM_DEV: "1",
        // SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY set by test
      };
  }
}

/**
 * Pro tier whose durable store is unreachable (GIT-67 / R4).
 *
 * This is the f9fa0461 condition reproduced honestly: a perfectly healthy
 * session with a dead SOT. The tier is forced to pro so the server believes
 * Supabase is its durable store, and the URL points at a closed port so every
 * request fails fast with a connection refusal — no mocking, no interception,
 * the real write path failing the real way.
 *
 * Port 1 is privileged and never listening, so failures are immediate rather
 * than timeouts; a harness that takes 30s per assertion does not get run.
 */
export function createOutageEnv(
  overrides: Record<string, string> = {}
): Record<string, string> {
  return {
    GITMEM_TIER: "pro",
    SUPABASE_URL: "http://127.0.0.1:1",
    SUPABASE_SERVICE_ROLE_KEY: "outage-harness-not-a-real-key",
    GITMEM_TABLE_PREFIX: "orchestra_",
    ...overrides,
  };
}

/**
 * Restart the MCP server while on-disk session state survives (GIT-51/GIT-67).
 *
 * The server is a separate long-lived process holding session identity in
 * memory; restarting it is what orphans that identity. Reusing the same
 * GITMEM_DIR/HOME is the whole point — the files persist, the process does
 * not, which is precisely the state the reported defect occurs in.
 *
 * Returns a fresh client. The caller must use it; the old one is closed.
 */
export async function restartServer(
  mcp: McpTestClient,
  env: Record<string, string> = {},
  options: { cwd?: string } = {}
): Promise<McpTestClient> {
  await mcp.cleanup();
  return createMcpClient(env, options);
}

/**
 * Read a thread row straight from Supabase, bypassing every gitmem code path.
 *
 * The acceptance standard for this sprint is the row, not the tool message, so
 * assertions need a channel the code under test cannot influence.
 *
 * STANDING INVARIANT — do not soften this to return null on error.
 *
 * Absent row → null. Unreachable store → throw. Those are different facts and
 * must stay different values. Collapsing them would make every row-absence
 * assertion pass whenever the store is merely down, which is the fail-open
 * class rebuilt inside the instrument that exists to detect it: a test suite
 * reporting "verified, no row written" when it verified nothing at all.
 *
 * If a caller finds the throw inconvenient, the correct fix is to handle the
 * unreachable case explicitly, never to erase the distinction here.
 */
export async function queryThreadRow(
  threadId: string,
  config: { url: string; key: string; tablePrefix?: string }
): Promise<Record<string, unknown> | null> {
  const table = `${config.tablePrefix ?? "orchestra_"}threads`;
  const endpoint = `${config.url}/rest/v1/${table}?thread_id=eq.${encodeURIComponent(threadId)}&select=*`;

  const response = await fetch(endpoint, {
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
    },
  });

  if (!response.ok) {
    throw new Error(
      `Row query failed (${response.status} ${response.statusText}) — store unreachable, NOT proof of absence`
    );
  }

  const rows = (await response.json()) as Record<string, unknown>[];
  return rows.length > 0 ? rows[0] : null;
}

/**
 * Whether real Supabase credentials are present.
 *
 * Row-level assertions need a live store. Tests gate on this and skip loudly
 * rather than passing vacuously — a suite that silently skips its only
 * real assertion is the same lie as a green message over an unwritten row.
 */
export function hasLiveSupabase(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/**
 * Core tools available in all tiers
 */
export const CORE_TOOLS = [
  "recall",
  "session_start",
  "session_close",
  "create_learning",
  "create_decision",
  "record_scar_usage",
  "search",
  "log",
];

/**
 * Pro tier tools (available in pro and dev)
 */
export const PRO_TOOLS = [
  "analyze",
  "gitmem-cache-status",
  "gitmem-cache-health",
  "gitmem-cache-flush",
];

/**
 * Dev-only tools (not available in pro)
 */
export const DEV_TOOLS = [
  "record_scar_usage_batch",
  "save_transcript",
  "get_transcript",
];

/**
 * Expected tool counts per tier.
 *
 * Derived from src/tools/definitions.ts gating logic:
 *   Total TOOLS array:        70
 *   CACHE_TOOL_NAMES (pro+):   6
 *   ANALYZE_TOOL_NAMES (pro+): 3
 *   BATCH_TOOL_NAMES (dev):    2
 *   TRANSCRIPT_TOOL_NAMES (dev): 4
 *   graph_traverse (pro+):     3
 *
 *   free = 75 - 6 - 3 - 2 - 4 - 3 = 57
 *   pro  = 75 - 2 - 4              = 69
 *   dev  = 34
 *
 * GIT-147 added retire_record, reopen_record, list_decisions and compaction_suggestions to every tier.
 *
 * If these numbers change, a tool was added/removed from definitions.ts.
 * Note: Aliases are hidden by default. Set GITMEM_FULL_ALIASES=1 to show all.
 */
export const EXPECTED_TOOL_COUNTS = {
  free: 29,
  pro: 34,
  dev: 38,
} as const;
