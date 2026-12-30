/**
 * GIT-103 E2E: two chats, one project, one gitmem server.
 *
 * The shape of the Claude desktop app: it starts one server and every chat's
 * calls arrive there. Each chat is told apart by the id its SessionStart hook
 * hands the agent, so the real hooks run here too. Nothing is mocked.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = resolve(__dirname, "../..");
const PROJECT = "git103";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const A = "chat-aaaa-1111";
const B = "chat-bbbb-2222";

const PLANS: Record<string, string> = {
  [A]: "run the database migration after a dry-run of the schema",
  [B]: "bump the release tag version with approval",
};

let home: string;
let repo: string;
let env: Record<string, string>;
let client: Client;

async function connect(name: string): Promise<Client> {
  const c = new Client({ name, version: "1.0.0" }, { capabilities: {} });
  await c.connect(new StdioClientTransport({ command: "node", args: [join(ROOT, "dist/index.js")], env, stderr: "ignore" }));
  return c;
}

async function call(tool: string, args: Record<string, unknown>, via = client): Promise<{ text: string; isError: boolean }> {
  const r = (await via.callTool({ name: tool, arguments: args })) as { content: { text?: string }[]; isError?: boolean };
  return { text: r.content.map((c) => c.text ?? "").join("\n"), isError: r.isError === true };
}

function hook(script: string, input: Record<string, unknown>): string {
  return execFileSync("bash", [join(ROOT, "hooks/scripts", script).replace(/\\/g, "/")], {
    cwd: repo, env: { ...env, GITMEM_ENABLED: "true" }, input: JSON.stringify(input), encoding: "utf8",
  });
}

/** What an agent does with the hook's instruction: call session_start with the arguments it names. */
async function start(chat: string, via = client): Promise<string> {
  const [, args] = hook("session-start.sh", { session_id: chat }).match(/session_start\((.*)\)/)!;
  const params = Object.fromEntries([...args.matchAll(/(\w+): "([^"]*)"/g)].map((m) => [m[1], m[2]]));
  return (await call("session_start", params, via)).text.match(UUID)![0];
}

const push = (chat: string) =>
  /"decision":\s*"block"/.test(
    hook("recall-check.sh", { session_id: chat, tool_name: "Bash", tool_input: { command: "git push origin main" } }),
  ) ? "BLOCKED" : "allowed";

const file = (id: string) => join(home, ".gitmem", "sessions", id, "session.json");
const session = (id: string) => JSON.parse(readFileSync(file(id), "utf8"));
const recalled = (id: string): string[] =>
  session(id).surfaced_scars.filter((s: { source: string }) => s.source === "recall").map((s: { scar_id: string }) => s.scar_id);
const notApplicable = (ids: string[]) =>
  ids.map((scar_id) => ({
    scar_id, decision: "N_A",
    evidence: "N_A: compared the scenario in this scar with the task and it is a different setting entirely.",
  }));

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "gitmem-git103-"));
  repo = join(home, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".gitmem"));
  writeFileSync(join(repo, ".gitmem", "config.json"), JSON.stringify({ project: PROJECT }));
  env = {
    ...(process.env as Record<string, string>),
    HOME: home, USERPROFILE: home, GITMEM_HOME: home, GITMEM_DIR: "", GITMEM_PROJECT: "",
    SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "", GITMEM_API_KEY: "", GITMEM_TIER: "free",
    // The hooks run from this process, as the desktop app runs them for every chat.
    GITMEM_CLIENT_PID: String(process.pid),
  };
  client = await connect("claude-ai");
});

afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("two chats of one project on one server", () => {
  let a: string, b: string;

  it("each chat gets its own session, and both stay open", async () => {
    a = await start(A);
    for (const [title, words] of [
      ["Database migrations need a dry-run first", PLANS[A]],
      ["Release tags need approval", PLANS[B]],
    ]) {
      await call("create_learning", {
        title, learning_type: "scar", severity: "high", project: PROJECT, gitmem_session_id: a,
        description: `${title}. ${words}.`,
        counter_arguments: ["You might think this is safe — but it is not.", "You might think this is rare — but it recurs."],
      });
    }
    b = await start(B);
    expect(b).not.toBe(a);
    expect(session(a).chat_id).toBe(A);
    expect(session(b).chat_id).toBe(B);
  });

  it("a chat gets its own session back after a compaction", async () => {
    expect(await start(A)).toBe(a);
    expect(await start(B)).toBe(b);
  });

  it("calls that overlap land in the session they name", async () => {
    await Promise.all([
      call("recall", { plan: PLANS[A], match_count: 1, gitmem_session_id: a }),
      call("recall", { plan: PLANS[B], match_count: 1, gitmem_session_id: b }),
    ]);
    expect(recalled(a)).toHaveLength(1);
    expect(recalled(b)).toHaveLength(1);
    expect(recalled(a)).not.toEqual(recalled(b));
  });

  it("one chat's unconfirmed scar does not hold up the other's push", async () => {
    expect((await call("confirm_scars", { confirmations: notApplicable(recalled(b)), gitmem_session_id: b })).text).toMatch(/ACCEPTED/);
    expect(push(B)).toBe("allowed");
    expect(push(A)).toBe("BLOCKED");
  });

  it("a thread is recorded under the chat that made it, not the last one to start", async () => {
    await call("create_thread", { text: "Write down the migration steps", gitmem_session_id: a });
    const threads = JSON.parse(readFileSync(join(home, ".gitmem", "threads.json"), "utf8"));
    expect(threads.find((t: { text: string }) => /migration steps/.test(t.text)).source_session).toBe(a);
  });

  it("a chat that reaches gitmem through a second server still files under its own session", async () => {
    const bridge = await connect("claude-ai");
    try {
      await call("session_start", { project: "another-project", chat_id: "bridge-chat" }, bridge);
      await call("create_thread", { text: "Ask who approves the release", gitmem_session_id: b }, bridge);
      // No project on either call: it comes from the session. Free-tier threads do not record one.
      await call("create_learning", {
        title: "Approvals live in the release channel", learning_type: "win", description: "Look there first.", gitmem_session_id: b,
      }, bridge);
      const stored = (name: string) => JSON.parse(readFileSync(join(home, ".gitmem", name), "utf8"));
      expect(stored("threads.json").find((t: { text: string }) => /approves the release/.test(t.text)).source_session).toBe(b);
      expect(stored("learnings.json").find((l: { title: string }) => /release channel/.test(l.title)).project).toBe(PROJECT);
      expect(session(b).pid).not.toBe(session((await start("bridge-chat", bridge))).pid);
    } finally {
      await bridge.close();
      hook("session-end.sh", { session_id: "bridge-chat" });
    }
  });

  it("a call that does not say which chat it is from is refused, with both sessions named", async () => {
    const before = [recalled(a), recalled(b)];
    const r = await call("recall", { plan: PLANS[A] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(a);
    expect(r.text).toContain(b);
    expect(r.text).toContain("gitmem_session_id");
    expect([recalled(a), recalled(b)]).toEqual(before);
    // Reading changes nothing in a session, so it is answered.
    expect((await call("search", { query: "migration" })).isError).toBe(false);
  });

  it("both sessions are found again after the server restarts", async () => {
    await client.close();
    client = await connect("claude-ai");
    expect((await call("recall", { plan: PLANS[B] })).isError).toBe(true);
    const r = await call("confirm_scars", { confirmations: notApplicable(recalled(a)), gitmem_session_id: a });
    expect(r.text).toMatch(/ACCEPTED/);
    expect(push(A)).toBe("allowed");
    // A was picked up again; B is still another chat's, not the only one left.
    expect((await call("recall", { plan: PLANS[B] })).isError).toBe(true);
    expect(await start(B)).toBe(b);
  });

  it("a chat that is over is no longer counted", async () => {
    hook("session-end.sh", { session_id: B });
    expect((await call("list_threads", {})).isError).toBe(false);
    const r = await call("absorb_observations", { observations: [{ source: "helper", text: "It ran.", severity: "info" }] });
    expect(r.isError).toBe(false);
    expect(await start(B)).toBe(b); // reopened
    expect((await call("recall", { plan: PLANS[B] })).isError).toBe(true);
  });

  it("closing one leaves the other open", async () => {
    const r = await call("session_close", { gitmem_session_id: a, close_type: "quick" });
    expect(r.text).not.toMatch(/ERROR|FAILED/);
    expect(existsSync(file(a))).toBe(false);
    expect((await call("recall", { plan: PLANS[B], match_count: 1 })).isError).toBe(false);
    expect(session(b).session_id).toBe(b);
  });
});

describe("Claude Code, which starts a server per terminal", () => {
  it("keeps one session through /clear, and never has to name it", async () => {
    const terminal = await connect("claude-code");
    try {
      const first = await start("terminal-chat-1", terminal);
      expect(await start("terminal-chat-2", terminal)).toBe(first);
      expect(session(first).chat_id).toBe("terminal-chat-2");
      expect((await call("recall", { plan: PLANS[A] }, terminal)).isError).toBe(false);
    } finally {
      await terminal.close();
    }
  });
});
