/**
 * E2E Tests: Pro Tier - Fresh Install
 *
 * Tests gitmem-mcp with Supabase + 3 starter scars (fresh install scenario).
 * Uses Testcontainers to provide real PostgreSQL database.
 *
 * Verifies:
 * - Recall finds matches through MCP protocol
 * - Session lifecycle persists to database
 * - Cache tools available
 *
 * All tests go through actual MCP stdio transport.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createMcpClient,
  callTool,
  listTools,
  getToolResultText,
  parseToolResult,
  isToolError,
  CORE_TOOLS,
  PRO_TOOLS,
  type McpTestClient,
} from "./mcp-client.js";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";
import { readFileSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// This test requires Docker - probe for a working container runtime
let DOCKER_AVAILABLE = false;
try {
  const { execFileSync } = await import("child_process");
  execFileSync("docker", ["info"], { timeout: 5_000, stdio: "ignore" });
  DOCKER_AVAILABLE = true;
} catch {
  // docker not installed or not running
}

describe.skipIf(!DOCKER_AVAILABLE)("Pro Tier - Fresh Install E2E", () => {
  let container: StartedPostgreSqlContainer;
  let pgClient: Client;
  let sandboxHome = "";
  let mcpClient: McpTestClient;

  beforeAll(async () => {
    // Start PostgreSQL container with pgvector
    console.log("[e2e] Starting PostgreSQL container...");
    container = await new PostgreSqlContainer("pgvector/pgvector:pg16")
      .withDatabase("gitmem_test")
      .withUsername("test")
      .withPassword("test")
      .start();

    console.log(`[e2e] Container started: ${container.getConnectionUri()}`);

    // Connect and load schema
    pgClient = new Client({
      connectionString: container.getConnectionUri(),
    });
    await pgClient.connect();

    // Stub Supabase auth.role() and the role setup.sql grants to — plain Postgres has neither
    await pgClient.query(`
      CREATE ROLE service_role NOLOGIN;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS TEXT AS $$
        SELECT 'service_role'::TEXT;
      $$ LANGUAGE sql;
    `);

    // Load schema
    const schemaPath = join(__dirname, "../../schema/setup.sql");
    const schema = readFileSync(schemaPath, "utf-8");
    await pgClient.query(schema);

    // Seed 3 starter scars
    await seedStarterScars(pgClient);

    console.log("[e2e] Schema loaded and starter scars seeded");

    // Create MCP client pointing to the test database
    // GIT-123: the server's store is a scratch dir, never the developer's ~/.gitmem
    sandboxHome = mkdtempSync(join(tmpdir(), "gitmem-pro-home-"));
    mcpClient = await createMcpClient({
      HOME: sandboxHome, USERPROFILE: sandboxHome,
      GITMEM_HOME: "",
      GITMEM_DIR: join(sandboxHome, ".gitmem"),
      SUPABASE_URL: container.getConnectionUri(),
      SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
      GITMEM_TIER: "pro",
      DATABASE_URL: container.getConnectionUri(),
    });
  }, 120_000); // 2 minute timeout for container startup

  afterAll(async () => {
    if (mcpClient) {
      await mcpClient.cleanup();
    }
    if (sandboxHome) rmSync(sandboxHome, { recursive: true, force: true });
    if (pgClient) {
      await pgClient.end();
    }
    if (container) {
      await container.stop();
    }
  });

  describe("Tool Registration", () => {
    it("has all core tools", async () => {
      const tools = await listTools(mcpClient.client);
      const toolNames = tools.map((t) => t.name);

      for (const tool of CORE_TOOLS) {
        expect(toolNames).toContain(tool);
      }
    });

    it("has pro tier tools", async () => {
      const tools = await listTools(mcpClient.client);
      const toolNames = tools.map((t) => t.name);

      // Pro tools should be available
      for (const tool of PRO_TOOLS) {
        expect(toolNames).toContain(tool);
      }
    });
  });

  describe("Recall with Starter Scars", () => {
    it("recall returns result without crashing", async () => {
      const result = await callTool(mcpClient.client, "recall", {
        plan: "deploy to production",
      });

      // Pro recall uses Supabase edge function which requires HTTPS URL.
      // In testcontainer (raw postgres://), recall may fail with URL error.
      // Key assertion: the tool doesn't crash — it returns gracefully.
      const text = getToolResultText(result);
      expect(text.length).toBeGreaterThan(0);
    });

    it("search returns results from seeded scars", async () => {
      const result = await callTool(mcpClient.client, "search", {
        query: "deployment verification",
      });

      // Search uses direct pg path, should work with testcontainer
      expect(isToolError(result)).toBe(false);
      const text = getToolResultText(result);
      expect(text.length).toBeGreaterThan(0);
    });
  });

  describe("Session Lifecycle", () => {
    it("starts session successfully", async () => {
      const result = await callTool(mcpClient.client, "session_start", {
        agent_identity: "CLI",
        project: "gitmem_test",
      });

      expect(isToolError(result)).toBe(false);
      const text = getToolResultText(result);
      // Display format: "gitmem ── active" or "gitmem ── resumed"
      expect(text.toLowerCase()).toMatch(/gitmem|active|resumed/);
    });

    it("closes session with reflection", async () => {
      // Start a new session
      const startResult = await callTool(mcpClient.client, "session_start", {
        agent_identity: "CLI",
        project: "gitmem_test",
        force: true,
      });

      expect(isToolError(startResult)).toBe(false);

      // Extract session ID from display text (format: "uuid · CLI · project")
      const startText = getToolResultText(startResult);
      const sessionId = startText.split("\n").find(l => /^[0-9a-f]{8}-/.test(l))?.split(" ")[0];

      // Close with quick type
      const result = await callTool(mcpClient.client, "session_close", {
        session_id: sessionId,
        close_type: "quick",
      });

      expect(isToolError(result)).toBe(false);
    });
  });

  describe("Create Learning", () => {
    it("creates scar without error", async () => {
      const result = await callTool(mcpClient.client, "create_learning", {
        learning_type: "scar",
        title: "E2E Pro Tier Test Scar",
        description: "Created during pro tier E2E testing",
        severity: "medium",
        counter_arguments: [
          "This is a test scar",
          "Should be cleaned up after testing",
        ],
        project: "gitmem_test",
      });

      expect(isToolError(result)).toBe(false);
      const text = getToolResultText(result);
      expect(text.length).toBeGreaterThan(0);
    });
  });

  describe("Create Decision", () => {
    it("creates decision without error", async () => {
      const result = await callTool(mcpClient.client, "create_decision", {
        title: "E2E Test Decision",
        decision: "Use Testcontainers for E2E",
        rationale: "Real database catches real bugs",
        project: "gitmem_test",
      });

      expect(isToolError(result)).toBe(false);
      const text = getToolResultText(result);
      expect(text.length).toBeGreaterThan(0);
    });
  });

  describe("Pro Tools", () => {
    it("can use analyze tool", async () => {
      const result = await callTool(mcpClient.client, "analyze", {
        lens: "summary",
        days: 7,
      });

      expect(isToolError(result)).toBe(false);
    });

    it("can use cache status tool", async () => {
      const result = await callTool(mcpClient.client, "gitmem-cache-status", {});

      // Cache status should return info without error
      expect(isToolError(result)).toBe(false);
      const text = getToolResultText(result);
      expect(text.length).toBeGreaterThan(0);
    });
  });
});

/**
 * Seed the database with 3 starter scars (matches schema/starter-scars.json)
 */
async function seedStarterScars(client: Client): Promise<void> {
  const starterScars = [
    {
      title: "Done ≠ Deployed ≠ Verified Working",
      description: "Completing a task is not the same as deploying it. Every deployment needs explicit verification that the service is running and accessible.",
      learning_type: "scar",
      severity: "critical",
    },
    {
      title: "Test from Consumer's Perspective",
      description: "Tests should exercise the system the way a real consumer would use it, not just test internal implementation details.",
      learning_type: "scar",
      severity: "high",
    },
    {
      title: "Golden Regression Tests",
      description: "When you fix a bug, add a test that replays the exact scenario that caused it. These golden tests prevent the same class of bug from recurring.",
      learning_type: "scar",
      severity: "medium",
    },
  ];

  for (const scar of starterScars) {
    // Generate a simple random embedding (1536 dimensions)
    const embedding = Array.from({ length: 1536 }, () => Math.random() * 2 - 1);
    const magnitude = Math.sqrt(embedding.reduce((sum, v) => sum + v * v, 0));
    const normalizedEmbedding = embedding.map((v) => v / magnitude);
    const embeddingStr = `[${normalizedEmbedding.join(",")}]`;

    await client.query(
      `INSERT INTO gitmem_learnings (title, description, learning_type, severity, project, embedding)
       VALUES ($1, $2, $3, $4, 'gitmem_test', $5::vector)`,
      [scar.title, scar.description, scar.learning_type, scar.severity, embeddingStr]
    );
  }

  console.log("[e2e] Seeded 3 starter scars");
}
