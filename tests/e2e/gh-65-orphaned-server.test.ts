/**
 * GitHub issue 65: a Pro server whose client has gone must exit. Its refresh
 * timer kept the process alive, polling the store until someone killed it.
 *
 * Starts the built server against a local HTTP server; no Docker, no credentials.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";

let child: ChildProcess | undefined;
let store: Server | undefined;
let home = "";
afterEach(() => {
  child?.kill("SIGKILL");
  store?.closeAllConnections();
  store?.close();
  rmSync(home, { recursive: true, force: true });
});

/** A store with no rows. `delayMs` holds back the answer to a saved row. */
async function startServer(delayMs = 0) {
  const saved: string[] = [];
  store = createServer((req, res) => {
    req.resume();
    req.on("end", () => setTimeout(() => {
      if (req.method === "POST") saved.push(req.url ?? "");
      res.setHeader("content-type", "application/json");
      res.setHeader("content-range", "*/0");
      res.end("[]");
    }, req.method === "POST" ? delayMs : 0));
  });
  await new Promise<void>((resolve) => store!.listen(0, "127.0.0.1", resolve));
  home = mkdtempSync(join(tmpdir(), "gitmem-65-"));
  child = spawn(process.execPath, [join(__dirname, "../../dist/index.js")], {
    cwd: home,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, GITMEM_DIR: join(home, ".gitmem"), GITMEM_TIER: "pro", GITMEM_SEARCH_MODE: "local",
      SUPABASE_URL: `http://127.0.0.1:${(store!.address() as AddressInfo).port}`, SUPABASE_SERVICE_ROLE_KEY: "test-key",
    },
  });
  let log = "";
  child.stdout!.resume();
  child.stderr!.on("data", (d) => (log += d));
  const exited = new Promise<number | null>((resolve) => child!.on("exit", resolve));
  await expect.poll(() => log, { timeout: 15_000 }).toContain("GitMem initialized");
  return { saved, exitWithin: (ms: number) => Promise.race([exited, new Promise((r) => setTimeout(() => r("still running"), ms))]) };
}
const send = (message: object) => child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

describe("a server whose client has gone (GitHub issue 65)", () => {
  it("exits, although the periodic refresh is on", async () => {
    const server = await startServer();
    child!.stdin!.end();
    expect(await server.exitWithin(5_000)).toBe(0);
  });

  it("finishes a save that is under way first", async () => {
    const server = await startServer(1_500);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "create_decision", arguments: { title: "t", decision: "d", rationale: "r" } } });
    await new Promise((r) => setTimeout(r, 500));
    child!.stdin!.end();
    expect(await server.exitWithin(10_000)).toBe(0);
    expect(server.saved.join()).toContain("gitmem_decisions");
  });
});
