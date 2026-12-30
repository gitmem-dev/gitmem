/**
 * Unit tests for the activate command
 *
 * Verifies what activate leaves on disk and prints, not the order of its steps:
 * - config.json is written owner-only (0600), an older open file is tightened
 *   and the command says so, and a chmod failure warns without stopping
 * - OPENROUTER_BASE_URL and GITMEM_LICENSE_URL are never saved
 * - --no-save-keys writes none of the credentials, keeps what is already there,
 *   and is accepted before or after the license key
 * - without the option the credentials are saved as before
 * - a credential from a file (_FILE) is used but never saved, and an unusable
 *   file stops the command before anything is sent
 *
 * fetch is stubbed and the store is a temp folder: no network, no real store.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const TEST_DIR = path.join(os.tmpdir(), `gitmem-activate-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const WORK_DIR = `${TEST_DIR}-cwd`;

vi.mock("../../../src/services/gitmem-dir.js", () => ({
  getGitmemDir: () => TEST_DIR,
  // A fresh store has no install id, so activate generates and saves one.
  getInstallId: () => null,
}));

vi.mock("../../../src/services/license.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/license.js")>()),
  validateLicense: vi.fn(),
  clearLicenseCache: vi.fn(),
}));

vi.mock("../../../src/commands/migrate-local.js", () => ({
  hasLocalData: () => false,
  hasPreMigrationData: () => false,
  migrateLocalToSupabase: vi.fn(),
  reimportFromBackups: vi.fn(),
  archiveLocalData: vi.fn(() => []),
}));

// Pass-through spy so a test can make chmod fail.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, chmodSync: vi.fn(actual.chmodSync) };
});

import { main } from "../../../src/commands/activate.js";
import { resetSecretFiles, validateLicense } from "../../../src/services/license.js";

const isWindows = process.platform === "win32";
const CREDENTIAL_KEYS = ["api_key", "supabase_url", "supabase_key", "openrouter_key", "database_url"];
const ENV_VALUES = {
  GITMEM_API_KEY: "gitmem_dev_test",
  SUPABASE_URL: "https://test.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "eyJ-service-role-test",
  OPENROUTER_API_KEY: "sk-or-test-key",
};

describe("activate command", () => {
  const configPath = path.join(TEST_DIR, "config.json");
  let out: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

  const readConfig = () => JSON.parse(fs.readFileSync(configPath, "utf-8"));

  beforeEach(() => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(WORK_DIR, { recursive: true });

    for (const name of ["GITMEM_API_KEY", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "OPENROUTER_API_KEY",
      "OPENROUTER_BASE_URL", "GITMEM_LICENSE_URL", "DATABASE_URL", "SUPABASE_ACCESS_TOKEN", "SUPABASE_KEY", "GITMEM_API_KEY_FILE", "SUPABASE_URL_FILE",
      "SUPABASE_SERVICE_ROLE_KEY_FILE", "OPENROUTER_API_KEY_FILE"]) {
      vi.stubEnv(name, undefined);
    }
    for (const [name, value] of Object.entries(ENV_VALUES)) vi.stubEnv(name, value);

    vi.mocked(validateLicense).mockResolvedValue({ valid: true, tier: "pro", message: "ok" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    vi.spyOn(process, "cwd").mockReturnValue(WORK_DIR);
    Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });

    out = "";
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      out += a.map(String).join(" ") + "\n";
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit called");
    }) as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (stdinTty) Object.defineProperty(process.stdin, "isTTY", stdinTty);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.rmSync(WORK_DIR, { recursive: true, force: true });
  });

  describe("owner-only config.json", () => {
    it.skipIf(isWindows)("tightens an existing 0644 file and says so (AC-14.1)", async () => {
      fs.writeFileSync(configPath, JSON.stringify({ api_key: "gitmem_dev_old" }));
      fs.chmodSync(configPath, 0o644);

      await main([]);

      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      const config = readConfig();
      expect(config.api_key).toBe(ENV_VALUES.GITMEM_API_KEY);
      expect(config.supabase_key).toBe(ENV_VALUES.SUPABASE_SERVICE_ROLE_KEY);
      expect(out).toContain(`Restricted ${configPath} to your user account (was 0644)`);
    });

    it.skipIf(isWindows)("creates a new file at 0600 with no Restricted line (AC-14.2)", async () => {
      await main([]);

      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
      expect(out).not.toContain("Restricted");
    });

    it.skipIf(isWindows)("warns with the chmod command when it cannot restrict, and still saves (AC-14.3)", async () => {
      fs.writeFileSync(configPath, JSON.stringify({ api_key: "gitmem_dev_old" }));
      fs.chmodSync(configPath, 0o644);
      vi.mocked(fs.chmodSync).mockImplementationOnce(() => {
        throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      });

      await main([]);

      expect(exitSpy).not.toHaveBeenCalled();
      expect(readConfig().api_key).toBe(ENV_VALUES.GITMEM_API_KEY);
      expect(out).toContain("Could not restrict");
      expect(out).toContain(`chmod 600 ${configPath}`);
    });
  });

  it("never saves OPENROUTER_BASE_URL (AC-9.1)", async () => {
    vi.stubEnv("OPENROUTER_BASE_URL", "https://gw.example/v1");

    await main([]);

    expect(readConfig()).not.toHaveProperty("openrouter_base_url");
    expect(fs.readFileSync(configPath, "utf-8")).not.toContain("gw.example");
  });

  it("never saves GITMEM_LICENSE_URL, with or without --no-save-keys", async () => {
    vi.stubEnv("GITMEM_LICENSE_URL", "http://127.0.0.1:8787/license-gw");

    await main([]);
    expect(fs.readFileSync(configPath, "utf-8")).not.toContain("license-gw");

    fs.rmSync(configPath, { force: true });
    await main(["--no-save-keys"]);
    expect(fs.readFileSync(configPath, "utf-8")).not.toContain("license-gw");
  });

  describe("--no-save-keys", () => {
    it("writes none of the credentials, only install_id, and says so (AC-30.1)", async () => {
      await main(["--no-save-keys"]);

      expect(exitSpy).not.toHaveBeenCalled();
      const config = readConfig();
      expect(config.install_id).toBeTruthy();
      for (const key of CREDENTIAL_KEYS) expect(config).not.toHaveProperty(key);
      const text = fs.readFileSync(configPath, "utf-8");
      for (const value of Object.values(ENV_VALUES)) expect(text).not.toContain(value);
      expect(out).toContain("Credentials not saved");
      if (!isWindows) expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    });

    it("leaves values already in the file as they are and adds no other credential (AC-30.2)", async () => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({ project: "my-project", feedback_enabled: true, api_key: "gitmem_dev_old" }),
      );

      await main(["--no-save-keys"]);

      const config = readConfig();
      expect(config.project).toBe("my-project");
      expect(config.feedback_enabled).toBe(true);
      expect(config.api_key).toBe("gitmem_dev_old");
      for (const key of CREDENTIAL_KEYS.filter((k) => k !== "api_key")) expect(config).not.toHaveProperty(key);
    });

    it("says which earlier keys are still in the file and that deactivate --keys-only removes them", async () => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({ api_key: "gitmem_dev_old", supabase_key: "eyJ-old-service-role" }),
      );

      await main(["--no-save-keys"]);

      expect(out).toContain("Credentials not saved");
      expect(out).toContain(`api_key, supabase_key from an earlier activate are still in ${configPath}`);
      expect(out).toContain("Run: npx gitmem-mcp deactivate --keys-only to remove them");
      expect(out).not.toContain("gitmem_dev_old");
      expect(out).not.toContain("eyJ-old-service-role");
    });

    it("adds no such line when the file holds no credentials", async () => {
      await main(["--no-save-keys"]);

      expect(out).not.toContain("still in");
      expect(out).not.toContain("deactivate");
    });

    it("accepts the option before or after the license key (AC-30.3)", async () => {
      vi.stubEnv("GITMEM_API_KEY", undefined);

      await main(["--no-save-keys", "gitmem_dev_arg"]);
      expect(vi.mocked(validateLicense).mock.calls[0][0]).toBe("gitmem_dev_arg");

      fs.rmSync(configPath, { force: true });
      vi.mocked(validateLicense).mockClear();

      await main(["gitmem_dev_arg", "--no-save-keys"]);
      expect(vi.mocked(validateLicense).mock.calls[0][0]).toBe("gitmem_dev_arg");
    });

    it("still saves the credentials without the option (AC-30.4)", async () => {
      await main([]);

      const config = readConfig();
      expect(config.api_key).toBe(ENV_VALUES.GITMEM_API_KEY);
      expect(config.supabase_url).toBe(ENV_VALUES.SUPABASE_URL);
      expect(config.supabase_key).toBe(ENV_VALUES.SUPABASE_SERVICE_ROLE_KEY);
      expect(config.openrouter_key).toBe(ENV_VALUES.OPENROUTER_API_KEY);
      expect(out).not.toContain("Credentials not saved");
    });
  });

  describe("credentials from files (GIT-141)", () => {
    const FILES_DIR = `${TEST_DIR}-files`;
    const useFiles = (names: string[]) => {
      fs.mkdirSync(FILES_DIR, { recursive: true });
      for (const name of names) {
        fs.writeFileSync(path.join(FILES_DIR, name), `${ENV_VALUES[name as keyof typeof ENV_VALUES]}\n`);
        vi.stubEnv(name, undefined);
        vi.stubEnv(`${name}_FILE`, path.join(FILES_DIR, name));
      }
    };

    beforeEach(() => resetSecretFiles());
    afterEach(() => fs.rmSync(FILES_DIR, { recursive: true, force: true }));

    it("uses them, saves none of them, and says which", async () => {
      useFiles(Object.keys(ENV_VALUES));

      await main([]);

      expect(vi.mocked(validateLicense).mock.calls[0][0]).toBe(ENV_VALUES.GITMEM_API_KEY);
      const supabaseCalls = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith(ENV_VALUES.SUPABASE_URL));
      expect(supabaseCalls.length).toBeGreaterThan(0);
      expect((supabaseCalls[0][1]?.headers as Record<string, string>).apikey).toBe(ENV_VALUES.SUPABASE_SERVICE_ROLE_KEY);
      for (const key of CREDENTIAL_KEYS) expect(readConfig()).not.toHaveProperty(key);
      expect(out).toContain(
        "Not saved, because they come from a file: GITMEM_API_KEY_FILE, SUPABASE_URL_FILE, SUPABASE_SERVICE_ROLE_KEY_FILE, OPENROUTER_API_KEY_FILE"
      );
      for (const value of [ENV_VALUES.GITMEM_API_KEY, ENV_VALUES.SUPABASE_SERVICE_ROLE_KEY, ENV_VALUES.OPENROUTER_API_KEY]) {
        expect(out).not.toContain(value);
      }
    });

    it("still saves the ones from plain variables, and names an old saved key a file replaces", async () => {
      fs.writeFileSync(configPath, JSON.stringify({ supabase_key: "old-saved-key" }));
      useFiles(["SUPABASE_SERVICE_ROLE_KEY"]);

      await main([]);

      const config = readConfig();
      expect(config.api_key).toBe(ENV_VALUES.GITMEM_API_KEY);
      expect(config.supabase_url).toBe(ENV_VALUES.SUPABASE_URL);
      expect(config.openrouter_key).toBe(ENV_VALUES.OPENROUTER_API_KEY);
      expect(config.supabase_key).toBe("old-saved-key");
      expect(out).toContain("supabase_key from an earlier activate is still in");
      expect(out).not.toContain("old-saved-key");
    });

    it("stops before the license check when a file is unusable, and writes nothing", async () => {
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", undefined);
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY_FILE", path.join(FILES_DIR, "missing"));

      await expect(main([])).rejects.toThrow("process.exit called");

      expect(validateLicense).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(fs.existsSync(configPath)).toBe(false);
    });

    it("does not start taking the older name SUPABASE_KEY", async () => {
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", undefined);
      vi.stubEnv("SUPABASE_KEY", "older-name-key");

      await main([]);

      expect(readConfig()).not.toHaveProperty("supabase_key");
    });
  });
});
