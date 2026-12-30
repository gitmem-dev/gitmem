/**
 * GIT-141: credentials from files (<NAME>_FILE), OPENAI_BASE_URL, and what
 * `check` and `health` say about the embedding provider.
 *
 * Real files in a temp folder. fetch is stubbed: no network, no real store.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const TEST_DIR = mkdtempSync(join(tmpdir(), "gitmem-secret-files-test-"));
// cache.ts reads GITMEM_CACHE_DIR when it is imported (via check.ts), so set it first.
process.env.GITMEM_CACHE_DIR = join(TEST_DIR, "cache");
const CONFIG_PATH = join(TEST_DIR, "config.json");

vi.mock("../../../src/services/gitmem-dir.js", () => ({
  getGitmemDir: () => TEST_DIR,
  getInstallId: () => "test-install-id",
}));

const NAMES = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "GITMEM_API_KEY"];
const OTHER_ENV = [
  "GITMEM_TIER", "GITMEM_DEV", "GITMEM_SEARCH_MODE", "OPENROUTER_BASE_URL", "OPENAI_BASE_URL", "OLLAMA_URL",
  "GITMEM_EMBEDDING_PROVIDER", "GITMEM_OLLAMA_MODEL", "GITMEM_EMBEDDING_DIM",
];

let stderr: string;
let fetchMock: ReturnType<typeof vi.fn>;
let fileCount = 0;

/** Write a secret file and return its path. */
function secretFile(contents: string): string {
  const path = join(TEST_DIR, `secret-${++fileCount}`);
  writeFileSync(path, contents);
  return path;
}
function saveConfig(config: unknown): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(config));
}
const license = () => import("../../../src/services/license.js");
const tier = () => import("../../../src/services/tier.js");
const embedding = () => import("../../../src/services/embedding.js");

beforeEach(() => {
  for (const name of [...NAMES, ...NAMES.map((n) => `${n}_FILE`), ...OTHER_ENV]) vi.stubEnv(name, undefined);
  vi.resetModules();
  stderr = "";
  const collect = (...args: unknown[]) => { stderr += args.map(String).join(" ") + "\n"; };
  vi.spyOn(console, "error").mockImplementation(collect);
  vi.spyOn(console, "warn").mockImplementation(collect);
  fetchMock = vi.fn(async () => new Response("[]", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(CONFIG_PATH, { force: true });
});

afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));

describe("readSecret", () => {
  it.each(["SUPABASE_SERVICE_ROLE_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "GITMEM_API_KEY"] as const)(
    "reads %s from its file, trimmed, and prefers the environment value",
    async (name) => {
      const { readSecret } = await license();
      vi.stubEnv(`${name}_FILE`, secretFile("  from-file\n"));
      expect(readSecret(name)).toBe("from-file");

      vi.stubEnv(name, "from-env");
      expect(readSecret(name)).toBe("from-env");
    },
  );

  it("prefers the file to config.json, and uses config.json when neither variable is set", async () => {
    saveConfig({ supabase_url: "https://saved.example", supabase_key: "saved", openrouter_key: "saved-or", api_key: "saved-license" });
    const { getProConfig, getLicenseKey } = await license();
    expect(getProConfig()).toEqual({ supabaseUrl: "https://saved.example", supabaseKey: "saved", openrouterKey: "saved-or" });
    expect(getLicenseKey()).toBe("saved-license");

    vi.stubEnv("SUPABASE_URL_FILE", secretFile("https://file.example\n"));
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY_FILE", secretFile("file-key"));
    vi.stubEnv("OPENROUTER_API_KEY_FILE", secretFile("file-or"));
    vi.stubEnv("GITMEM_API_KEY_FILE", secretFile("file-license"));
    expect(getProConfig()).toEqual({ supabaseUrl: "https://file.example", supabaseKey: "file-key", openrouterKey: "file-or" });
    expect(getLicenseKey()).toBe("file-license");
  });

  it("accepts SUPABASE_KEY and SUPABASE_KEY_FILE, after both forms of the current name", async () => {
    const { readSecret } = await license();
    vi.stubEnv("SUPABASE_KEY_FILE", secretFile("old-file"));
    expect(readSecret("SUPABASE_SERVICE_ROLE_KEY")).toBe("old-file");
    vi.stubEnv("SUPABASE_KEY", "old-env");
    expect(readSecret("SUPABASE_SERVICE_ROLE_KEY")).toBe("old-env");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY_FILE", secretFile("current-file"));
    expect(readSecret("SUPABASE_SERVICE_ROLE_KEY")).toBe("current-file");
  });

  it("treats a blank _FILE variable as not set", async () => {
    saveConfig({ openrouter_key: "saved" });
    vi.stubEnv("OPENROUTER_API_KEY_FILE", "  ");
    const { readSecret } = await license();
    expect(readSecret("OPENROUTER_API_KEY")).toBe("saved");
    expect(stderr).toBe("");
  });

  it("reads a file once per process, and again after a restart", async () => {
    const path = secretFile("first");
    vi.stubEnv("OPENAI_API_KEY_FILE", path);
    const { readSecret } = await license();
    expect(readSecret("OPENAI_API_KEY")).toBe("first");
    writeFileSync(path, "rotated");
    expect(readSecret("OPENAI_API_KEY")).toBe("first");

    vi.resetModules();
    expect((await license()).readSecret("OPENAI_API_KEY")).toBe("rotated");
  });

  describe("an unusable file", () => {
    it.each([
      { label: "missing", path: () => join(TEST_DIR, "sk-looks-like-a-key"), reason: "ENOENT" },
      { label: "a folder", path: () => { const d = join(TEST_DIR, "folder"); mkdirSync(d, { recursive: true }); return d; }, reason: "EISDIR" },
      { label: "empty", path: () => secretFile("\n \n"), reason: "the file is empty" },
      { label: "more than one line", path: () => secretFile("KEY=sk-hidden\nOTHER=x"), reason: "one value" },
    ])("$label: warns once by name, and does not use the saved or the older key", async ({ path, reason }) => {
      saveConfig({ supabase_key: "saved" });
      vi.stubEnv("SUPABASE_KEY", "old-env");
      const filePath = path();
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY_FILE", filePath);
      const { readSecret, getProConfig, unusableSecretFiles } = await license();

      expect(readSecret("SUPABASE_SERVICE_ROLE_KEY")).toBe("");
      expect(getProConfig().supabaseKey).toBe("");
      expect(unusableSecretFiles()).toEqual(["SUPABASE_SERVICE_ROLE_KEY_FILE"]);

      expect(stderr.trim().split("\n")).toHaveLength(1);
      expect(stderr).toContain("SUPABASE_SERVICE_ROLE_KEY_FILE is not usable");
      expect(stderr).toContain(reason);
      expect(stderr).not.toContain("sk-hidden");
      expect(stderr).not.toContain(filePath);
    });

    it.each(["sk-key-in-the-wrong-file", "https://user:pw@x.example", "ftp://x.example"])(
      "a SUPABASE_URL file that does not hold a plain http(s) URL is refused without printing it",
      async (contents) => {
        vi.stubEnv("SUPABASE_URL_FILE", secretFile(contents));
        const { readSecret } = await license();
        expect(readSecret("SUPABASE_URL")).toBe("");
        expect(stderr).toContain("SUPABASE_URL_FILE is not usable");
        expect(stderr).not.toContain(contents);
      },
    );
  });
});

describe("what depends on the credentials", () => {
  it("the tier follows a file like the variable itself", async () => {
    expect((await tier()).getTier()).toBe("free");

    vi.resetModules();
    vi.stubEnv("SUPABASE_URL_FILE", secretFile("https://x.supabase.co"));
    expect((await tier()).getTier()).toBe("pro");

    vi.resetModules();
    vi.stubEnv("SUPABASE_URL_FILE", undefined);
    vi.stubEnv("GITMEM_API_KEY_FILE", secretFile("gitmem_pro_x"));
    expect((await tier()).getTier()).toBe("pro");
  });

  it("an unusable SUPABASE_URL file gives free, and the write path says NOT OK", async () => {
    vi.stubEnv("SUPABASE_URL_FILE", join(TEST_DIR, "nope"));
    expect((await tier()).getTier()).toBe("free");
    const { checkWritePathWithTimeout, formatWritePathLine } = await import("../../../src/services/write-health.js");
    const verdict = await checkWritePathWithTimeout();
    expect(verdict).toMatchObject({ ok: false, mode: "unusable_secret_file" });
    expect(formatWritePathLine(verdict)).toContain("SUPABASE_URL_FILE is not usable");
  });

  it("the search mode follows a URL from a file, never prints it, and still ignores a saved one", async () => {
    vi.stubEnv("GITMEM_TIER", "pro");
    vi.stubEnv("SUPABASE_URL_FILE", secretFile("http://127.0.0.1:54321"));
    expect((await import("../../../src/services/config.js")).loadConfig().resolvedSearchMode).toBe("remote");

    vi.resetModules();
    vi.stubEnv("SUPABASE_URL_FILE", secretFile("https://hidden-host.example"));
    expect((await import("../../../src/services/config.js")).loadConfig().resolvedSearchMode).toBe("local");
    expect(stderr).not.toContain("hidden-host");

    vi.resetModules();
    vi.stubEnv("SUPABASE_URL_FILE", undefined);
    saveConfig({ supabase_url: "http://127.0.0.1:54321", supabase_key: "k" });
    expect((await import("../../../src/services/config.js")).loadConfig().resolvedSearchMode).toBe("local");
  });
});

describe("embedding provider", () => {
  it("an unusable key file turns embeddings off instead of trying the next provider", async () => {
    vi.stubEnv("OPENAI_API_KEY_FILE", join(TEST_DIR, "nope"));
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    const { getEmbeddingState, formatEmbeddingLine } = await embedding();
    expect(getEmbeddingState().provider).toBe("none");
    expect(formatEmbeddingLine(getEmbeddingState())).toBe("Embeddings: off: OPENAI_API_KEY_FILE is not usable");
  });

  it("OPENAI_BASE_URL is used for embeddings", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("OPENAI_BASE_URL", " https://gw.example/openai/v1/ ");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ embedding: new Array(1536).fill(0.1) }] })));
    const { embed } = await embedding();
    await embed("hello");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["https://gw.example/openai/v1/embeddings"]);
  });

  it("without OPENAI_BASE_URL the OpenAI address is unchanged", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect((await embedding()).detectProvider().apiUrl).toBe("https://api.openai.com/v1/embeddings");
  });

  it.each(["ftp://x", "not a url", "https://user:pw@gw.example/v1", "https://gw.example/v1?key=hidden", "https://gw.example/v1#x"])(
    "an unusable OPENAI_BASE_URL sends nothing, to api.openai.com or OpenRouter, and is not printed",
    async (base) => {
      vi.stubEnv("OPENAI_API_KEY", "sk-test");
      vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
      vi.stubEnv("OPENAI_BASE_URL", base);
      const { embed, getEmbeddingState, formatEmbeddingLine } = await embedding();
      await expect(embed("hello")).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(formatEmbeddingLine(getEmbeddingState())).toBe("Embeddings: off: OPENAI_BASE_URL is not usable");
      expect(stderr).not.toContain(base);
    },
  );

  it("OPENAI_BASE_URL is not read from config.json", async () => {
    saveConfig({ openai_base_url: "https://saved.example/v1" });
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    expect((await embedding()).detectProvider().apiUrl).toBe("https://api.openai.com/v1/embeddings");
  });
});

describe("the health line for embeddings", () => {
  const line = async () => {
    const { getEmbeddingState, formatEmbeddingLine } = await embedding();
    return formatEmbeddingLine(getEmbeddingState());
  };

  it("names the provider, with no address when it is the default", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    expect(await line()).toBe("Embeddings: openrouter (openai/text-embedding-3-small, 1536 dimensions)");
  });

  it("shows the origin only when the address is not the default", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    vi.stubEnv("OPENROUTER_BASE_URL", "https://gw.example:8443/secret-path/v1");
    expect(await line()).toBe("Embeddings: openrouter (openai/text-embedding-3-small, 1536 dimensions, base https://gw.example:8443)");
  });

  it("never shows a username, password or path from OLLAMA_URL", async () => {
    vi.stubEnv("OLLAMA_URL", "http://user:hidden@ollama.example:11434/private");
    expect(await line()).toBe("Embeddings: ollama (nomic-embed-text, 768 dimensions, base http://ollama.example:11434)");
    expect(stderr).not.toContain("hidden");
    expect(stderr).not.toContain("private");
  });

  it("does not show the default Ollama address, or an OLLAMA_URL that is not a URL", async () => {
    vi.stubEnv("GITMEM_EMBEDDING_PROVIDER", "ollama");
    expect(await line()).toBe("Embeddings: ollama (nomic-embed-text, 768 dimensions)");
    vi.resetModules();
    vi.stubEnv("OLLAMA_URL", "localhost:11434");
    expect(await line()).toContain("base not an http(s) URL");
  });

  it("says why it is off", async () => {
    expect(await line()).toBe("Embeddings: off: no provider is configured");
    vi.resetModules();
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-test");
    vi.stubEnv("OPENROUTER_BASE_URL", "https://user:hidden@gw.example");
    expect(await line()).toBe("Embeddings: off: OPENROUTER_BASE_URL is not usable");
    vi.resetModules();
    vi.stubEnv("GITMEM_EMBEDDING_PROVIDER", "openai");
    expect(await line()).toBe("Embeddings: off: GITMEM_EMBEDDING_PROVIDER is openai but OPENAI_API_KEY is not set");
  });
});

describe("gitmem check", () => {
  const check = async () => (await import("../../../src/commands/check.js")).runQuickCheck();
  const modelCalls = () =>
    fetchMock.mock.calls
      .filter(([url]) => /\/models$|\/api\/tags$/.test(String(url)))
      .map(([url, init]) => [url, init?.headers?.Authorization]);

  it("uses the OpenRouter key activate saved", async () => {
    saveConfig({ openrouter_key: "sk-or-saved" });
    const { health, configuration } = await check();
    expect(configuration).toMatchObject({ embeddingProvider: "openrouter", embeddingConfigured: true });
    expect(health.embedding.status).toBe("pass");
    expect(modelCalls()).toEqual([["https://openrouter.ai/api/v1/models", "Bearer sk-or-saved"]]);
  });

  it("uses a key from a file, and OPENAI_BASE_URL", async () => {
    vi.stubEnv("OPENAI_API_KEY_FILE", secretFile("sk-file\n"));
    vi.stubEnv("OPENAI_BASE_URL", "https://gw.example/v1");
    expect((await check()).health.embedding.status).toBe("pass");
    expect(modelCalls()).toEqual([["https://gw.example/v1/models", "Bearer sk-file"]]);
  });

  it("follows GITMEM_EMBEDDING_PROVIDER, as the server does", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    vi.stubEnv("GITMEM_EMBEDDING_PROVIDER", "ollama");
    expect((await check()).configuration.embeddingProvider).toBe("ollama");
    expect(modelCalls()).toEqual([["http://localhost:11434/api/tags", undefined]]);
  });

  it("fails by name on unusable files, and sends nothing for them", async () => {
    vi.stubEnv("GITMEM_TIER", "pro");
    vi.stubEnv("SUPABASE_URL", "https://x.example");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY_FILE", join(TEST_DIR, "nope"));
    vi.stubEnv("OPENROUTER_API_KEY_FILE", join(TEST_DIR, "nope"));
    const { health } = await check();
    expect(health.supabase).toMatchObject({ status: "fail", message: expect.stringContaining("SUPABASE_SERVICE_ROLE_KEY_FILE") });
    expect(health.embedding).toMatchObject({ status: "fail", message: expect.stringContaining("OPENROUTER_API_KEY_FILE") });
    expect(modelCalls()).toEqual([]);
  });

  it("still skips when nothing is configured", async () => {
    expect((await check()).health.embedding).toEqual({ status: "skip", message: "No embedding provider configured" });
  });
});

describe("the health tool", () => {
  it("reports the embedding provider and unusable files, called over MCP", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-hidden");
    vi.stubEnv("OPENROUTER_BASE_URL", "https://user:hidden@gw.example");
    vi.stubEnv("GITMEM_API_KEY_FILE", join(TEST_DIR, "nope"));
    const { createServer } = await import("../../../src/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await server.connect(theirs);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(ours);

    const result = await client.callTool({ name: "health", arguments: {} });
    await client.close();

    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("Write path:");
    expect(text).toContain("Embeddings: off: OPENROUTER_BASE_URL is not usable");
    expect(text).toContain("Secret files: GITMEM_API_KEY_FILE not usable (NOT OK)");
    expect(text).not.toContain("hidden");
  });
});
