/**
 * License Key Validation for GitMem Pro Tier
 *
 * Detection chain:
 *   1. GITMEM_TIER env var (explicit override — testing/dev)
 *   2. License key (GITMEM_API_KEY, its _FILE or config.json; see readSecret):
 *      a. Check license-cache.json → if valid + not expired (72h) → return cached tier
 *      b. No cache → optimistic "pro" (validated async in runServer)
 *   3. No key + no Supabase URL (same three places) → free
 *   4. No key + Supabase URL → pro (backward compat for us)
 *
 * Async validation (validateLicense()):
 *   - Called in runServer() startup (non-blocking)
 *   - POST to hardcoded validation endpoint with api_key + install_id, or to
 *     GITMEM_LICENSE_URL's base when it is set (getLicenseCheckUrl)
 *   - Success: cache to ~/.gitmem/license-cache.json (72h TTL)
 *   - Failure: downgrade _tier to free, log warning
 *   - Network error: honor existing cache if valid, else downgrade
 *   - GITMEM_LICENSE_URL set but unusable: no request, no cache, invalid
 */

import * as fs from "fs";
import * as path from "path";
import { getGitmemDir, getInstallId } from "./gitmem-dir.js";
import { writePrivateFileSync } from "./private-file.js";

// The path the license check posts to, under the built-in URL or GITMEM_LICENSE_URL.
const VALIDATION_PATH = "/rest/v1/rpc/gitmem_validate_license";
// Hardcoded validation endpoint — calls RPC directly on our Supabase via PostgREST.
// Users only replace it to route the check through a gateway (GITMEM_LICENSE_URL).
const VALIDATION_URL = `https://cjptxyezuxdiinufgrrm.supabase.co${VALIDATION_PATH}`;
// Anon key for our project (safe to embed — RPC is SECURITY DEFINER, RLS blocks direct table access)
const VALIDATION_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNqcHR4eWV6dXhkaWludWZncnJtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjYxODY3MDMsImV4cCI6MjA4MTc2MjcwM30.L0oZy3LYCMikmZ15IUU5DnfJmucM37DJ14nUkM3AreY";

// Cache TTL: 72 hours
const CACHE_TTL_MS = 72 * 60 * 60 * 1000;

export interface LicenseValidationResult {
  valid: boolean;
  tier: string | null;
  message: string;
}

interface LicenseCache {
  valid: boolean;
  tier: string;
  validated_at: string;
  api_key_prefix: string;
  /** The URL that gave this answer. Absent in a cache written before GITMEM_LICENSE_URL. */
  validation_url?: string;
}

/**
 * The credentials gitmem reads, with the config.json field `activate` saves each
 * one in and an older name that is still accepted.
 */
const SECRETS = {
  SUPABASE_URL: { configField: "supabase_url" },
  SUPABASE_SERVICE_ROLE_KEY: { configField: "supabase_key", alias: "SUPABASE_KEY" },
  OPENROUTER_API_KEY: { configField: "openrouter_key" },
  OPENAI_API_KEY: {},
  GITMEM_API_KEY: { configField: "api_key" },
} satisfies Record<string, SecretSpec>;

interface SecretSpec {
  configField?: string;
  alias?: string;
}

export type SecretName = keyof typeof SECRETS;

export interface SecretLookup {
  /** Empty when the source is "none" or "unusable". */
  value: string;
  /** "unusable": a `<NAME>_FILE` variable is set, but its file gives no value. */
  source: "env" | "file" | "config" | "none" | "unusable";
  /** The variable that decided it, e.g. SUPABASE_KEY or OPENAI_API_KEY_FILE. Never a value. */
  variable?: string;
}

// Each secret file is read once per process, failures included, so hot paths do
// not re-read it and every part of the server sees the same value. A rotated
// file is picked up on restart. null = unusable (already warned).
const secretFiles = new Map<string, string | null>();

/** Forget what the secret files held (for testing). */
export function resetSecretFiles(): void {
  secretFiles.clear();
}

/** Why the contents cannot be used, or null. Never quotes them. */
function secretFileProblem(name: string, contents: string): string | null {
  if (!contents) return "the file is empty";
  // fetch() quotes a header value it refuses in its error, so a file with more
  // than one line must not get that far.
  if (/[\s\u0000-\u001f\u007f]/.test(contents)) return "the file must hold one value and nothing else";
  if (name === "SUPABASE_URL") {
    // fetch() also quotes a URL it refuses, which would show a key put in the wrong file.
    try {
      const url = new URL(contents);
      if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return null;
    } catch {
      // Not a URL
    }
    return "the file does not hold a plain http(s) URL";
  }
  return null;
}

/** The trimmed contents of the file `<name>_FILE` names, or null after one warning. */
function readSecretFile(name: string, filePath: string): string | null {
  const cacheKey = `${name}\n${filePath}`;
  const cached = secretFiles.get(cacheKey);
  if (cached !== undefined) return cached;

  let contents = "";
  let problem: string | null;
  try {
    contents = fs.readFileSync(filePath, "utf-8").trim();
    problem = secretFileProblem(name, contents);
  } catch (err) {
    // The code only: the full message quotes the path, which is the key itself
    // when someone puts a key in the _FILE variable by mistake.
    problem = `cannot read the file: ${(err as NodeJS.ErrnoException).code ?? "unknown error"}`;
  }
  if (problem) {
    console.error(
      `[gitmem:secrets] ${name}_FILE is not usable (${problem}); ${name} counts as not set and no other source is used for it.`
    );
  }

  const value = problem ? null : contents;
  secretFiles.set(cacheKey, value);
  return value;
}

/**
 * Look a credential up in the environment only: the variable, else the file
 * `<NAME>_FILE` names, else the same two for the older name.
 *
 * A `<NAME>_FILE` that is set but unusable ends the search. Going on would run
 * gitmem with a credential from another source, such as an old key in
 * config.json, without anyone noticing.
 */
export function findSecretInEnv(name: SecretName): SecretLookup {
  const { alias }: SecretSpec = SECRETS[name];
  for (const variable of alias ? [name, alias] : [name]) {
    const value = process.env[variable];
    if (value) return { value, source: "env", variable };

    const filePath = (process.env[`${variable}_FILE`] ?? "").trim();
    if (filePath) {
      const contents = readSecretFile(variable, filePath);
      return { value: contents ?? "", source: contents === null ? "unusable" : "file", variable: `${variable}_FILE` };
    }
  }
  return { value: "", source: "none" };
}

/** config.json as an object, or {} when it is missing or invalid. */
function readSavedConfig(): Record<string, unknown> {
  try {
    const configPath = path.join(getGitmemDir(), "config.json");
    if (fs.existsSync(configPath)) {
      return (JSON.parse(fs.readFileSync(configPath, "utf-8")) as Record<string, unknown> | null) ?? {};
    }
  } catch {
    // File doesn't exist or is invalid
  }
  return {};
}

/** findSecretInEnv, then config.json. Pass `saved` to look several up in one read of it. */
export function findSecret(name: SecretName, saved?: Record<string, unknown>): SecretLookup {
  const found = findSecretInEnv(name);
  const { configField }: SecretSpec = SECRETS[name];
  if (found.source !== "none" || !configField) return found;

  const value = (saved ?? readSavedConfig())[configField];
  return value && typeof value === "string" ? { value, source: "config" } : found;
}

/**
 * The one way to read a credential: environment variable, else the file
 * `<NAME>_FILE` names, else config.json. Empty string when there is none.
 * tests/unit/secret-reads.test.ts fails on a direct environment read elsewhere.
 */
export function readSecret(name: SecretName): string {
  return findSecret(name).value;
}

/** The `_FILE` variables that are set but unusable, e.g. ["SUPABASE_URL_FILE"]. Names only. */
export function unusableSecretFiles(): string[] {
  return (Object.keys(SECRETS) as SecretName[])
    .map((name) => findSecretInEnv(name))
    .filter((found) => found.source === "unusable")
    .map((found) => found.variable as string);
}

/**
 * Get the license key (readSecret), or null when there is none
 */
export function getLicenseKey(): string | null {
  return readSecret("GITMEM_API_KEY") || null;
}

/**
 * Get Pro config (Supabase + OpenRouter credentials), each resolved like readSecret
 */
export function getProConfig(): {
  supabaseUrl: string;
  supabaseKey: string;
  openrouterKey: string;
} {
  const saved = readSavedConfig();
  return {
    supabaseUrl: findSecret("SUPABASE_URL", saved).value,
    supabaseKey: findSecret("SUPABASE_SERVICE_ROLE_KEY", saved).value,
    openrouterKey: findSecret("OPENROUTER_API_KEY", saved).value,
  };
}

/** OpenAI's own base URL; `/embeddings` and `/models` are added to it. */
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

/** OpenRouter's own base URL; `/embeddings`, `/chat/completions` and `/models` are added to it. */
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

// One warning per process and per condition.
const warnedBaseUrl = new Set<string>();

function warnBaseUrlOnce(condition: string, message: string): void {
  if (warnedBaseUrl.has(condition)) return;
  warnedBaseUrl.add(condition);
  console.error(`[gitmem:license] ${message}`);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/**
 * Read a base URL from the environment variable `name`.
 *
 * Environment only — never read from config.json or saved by `activate`, like
 * GITMEM_TABLE_PREFIX. Unset, empty or whitespace-only → undefined, so the
 * caller uses its default.
 *
 * Returns null (after one warning that never prints the value; `effect` says
 * what happens then) when the value is not an absolute http(s) URL or contains
 * a username, password, query or fragment. Callers must then make no request
 * with it: never fall back to their default. A plain-http base on a host that is
 * not loopback is returned, with one warning that `keyName` is sent unencrypted.
 */
function readBaseUrlFromEnv(name: string, effect: string, keyName: string): string | null | undefined {
  const trimmed = (process.env[name] ?? "").trim();
  if (!trimmed) return undefined;

  const unusable = (reason: string): null => {
    warnBaseUrlOnce(`${name}:unusable:${reason}`, `${name} is not usable (${reason}); ${effect}.`);
    return null;
  };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return unusable("not a URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return unusable("scheme must be http or https");
  }
  if (parsed.username || parsed.password) {
    return unusable("must not contain a username or password");
  }
  // The parser reports a lone trailing "?" or "#" as an empty query or fragment,
  // so the raw string is checked as well.
  if (parsed.search || parsed.hash || trimmed.includes("?") || trimmed.includes("#")) {
    return unusable("must not contain a query or fragment");
  }

  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    warnBaseUrlOnce(`${name}:cleartext`, `${name} uses http to a non-local host; ${keyName} is sent unencrypted.`);
  }

  return trimmed.replace(/\/+$/, "");
}

/**
 * Resolve the OpenRouter base URL from the OPENROUTER_BASE_URL environment variable
 * (readBaseUrlFromEnv). Unset or blank → the default.
 *
 * Returns null when the value is unusable. Callers must then make no OpenRouter
 * request: never fall back to openrouter.ai.
 */
export function getOpenRouterBaseUrl(): string | null {
  const base = readBaseUrlFromEnv(
    "OPENROUTER_BASE_URL",
    "OpenRouter calls are off until it is fixed",
    "the OpenRouter key",
  );
  return base === undefined ? DEFAULT_OPENROUTER_BASE_URL : base;
}

/**
 * Full URL for an OpenRouter endpoint, or null when the base URL is unusable.
 */
export function getOpenRouterUrl(endpoint: "embeddings" | "chat/completions" | "models"): string | null {
  const base = getOpenRouterBaseUrl();
  return base === null ? null : `${base}/${endpoint}`;
}

/**
 * Full URL for an OpenAI endpoint, under OPENAI_BASE_URL or the default. Same rules
 * as OPENROUTER_BASE_URL (readBaseUrlFromEnv): null when the value is unusable, and
 * callers must then make no OpenAI request: never fall back to api.openai.com.
 */
export function getOpenAiUrl(endpoint: "embeddings" | "models"): string | null {
  const base = readBaseUrlFromEnv("OPENAI_BASE_URL", "OpenAI calls are off until it is fixed", "the OpenAI key");
  return base === null ? null : `${base ?? DEFAULT_OPENAI_BASE_URL}/${endpoint}`;
}

/**
 * URL the license check posts to.
 *
 * GITMEM_LICENSE_URL is a base URL, read like OPENROUTER_BASE_URL
 * (readBaseUrlFromEnv): when it is set, the check posts to
 * `<base>/rest/v1/rpc/gitmem_validate_license` with the same headers and body,
 * so a gateway that holds the license key can forward the check. Unset or
 * blank → the built-in URL.
 *
 * Returns null when the value is unusable: the check must then not be made, and
 * never falls back to the built-in URL. `deactivate` does not use this; it keeps
 * the built-in URL (getValidationUrl).
 */
export function getLicenseCheckUrl(): string | null {
  const base = readBaseUrlFromEnv(
    "GITMEM_LICENSE_URL",
    "no license check is made and the license counts as invalid until it is fixed",
    "the license key",
  );
  if (base === undefined) return VALIDATION_URL;
  return base === null ? null : `${base}${VALIDATION_PATH}`;
}

/**
 * Read cached license validation result
 */
function readLicenseCache(): LicenseCache | null {
  try {
    const cachePath = path.join(getGitmemDir(), "license-cache.json");
    if (!fs.existsSync(cachePath)) return null;

    const raw = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as LicenseCache;

    // An answer counts only for the URL that gave it, so setting, changing or
    // unsetting GITMEM_LICENSE_URL never reuses another server's answer. A cache
    // with no validation_url predates the variable and came from the built-in URL.
    if ((raw.validation_url ?? VALIDATION_URL) !== getLicenseCheckUrl()) {
      console.error("[gitmem:license] Cache is from another license URL; not used");
      return null;
    }

    const validatedAt = new Date(raw.validated_at).getTime();
    const now = Date.now();

    // Check TTL
    if (now - validatedAt > CACHE_TTL_MS) {
      console.error("[gitmem:license] Cache expired");
      return null;
    }

    return raw;
  } catch {
    return null;
  }
}

/**
 * Write license validation result to cache
 */
function writeLicenseCache(result: LicenseCache): void {
  try {
    const gitmemDir = getGitmemDir();
    if (!fs.existsSync(gitmemDir)) {
      fs.mkdirSync(gitmemDir, { recursive: true });
    }
    const cachePath = path.join(gitmemDir, "license-cache.json");
    writePrivateFileSync(cachePath, JSON.stringify(result, null, 2));
  } catch (err) {
    console.error("[gitmem:license] Failed to write cache:", err);
  }
}

/**
 * Delete license cache (used by deactivate)
 */
export function clearLicenseCache(): void {
  try {
    const cachePath = path.join(getGitmemDir(), "license-cache.json");
    if (fs.existsSync(cachePath)) {
      fs.unlinkSync(cachePath);
    }
  } catch {
    // Ignore
  }
}

/**
 * Check if license key has a valid cached result (non-async, for tier detection)
 */
export function getCachedLicenseTier(): string | null {
  const cache = readLicenseCache();
  if (cache && cache.valid) {
    return cache.tier;
  }
  return null;
}

/**
 * Validate license key against GitMem's Supabase RPC endpoint.
 * Calls gitmem_validate_license() via PostgREST using the anon key.
 * Returns the validation result.
 *
 * This is async and should be called non-blocking during startup.
 *
 * With GITMEM_LICENSE_URL set but unusable it makes no request and reads no
 * cache: the result is invalid, so the server drops to free and `activate` stops.
 */
export async function validateLicense(apiKey: string, installId: string): Promise<LicenseValidationResult> {
  const url = getLicenseCheckUrl();
  if (url === null) {
    return { valid: false, tier: null, message: "GITMEM_LICENSE_URL is not usable; no license check was made" };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: VALIDATION_ANON_KEY,
        Authorization: `Bearer ${VALIDATION_ANON_KEY}`,
      },
      body: JSON.stringify({ p_api_key: apiKey, p_install_id: installId }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return { valid: false, tier: null, message: `HTTP ${response.status}: ${text}` };
    }

    // PostgREST RPC returns an array of rows
    const rows = await response.json() as LicenseValidationResult[];
    const data = Array.isArray(rows) ? rows[0] : rows as unknown as LicenseValidationResult;

    if (!data) {
      return { valid: false, tier: null, message: "Empty validation response" };
    }

    // Cache successful validation
    if (data.valid && data.tier) {
      writeLicenseCache({
        valid: true,
        tier: data.tier,
        validated_at: new Date().toISOString(),
        api_key_prefix: apiKey.substring(0, 16) + "...",
        validation_url: url,
      });
    }

    return data;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Unknown error";

    // Network error: honor existing cache
    const cache = readLicenseCache();
    if (cache && cache.valid) {
      console.error(`[gitmem:license] Network error, using cached validation: ${message}`);
      return { valid: true, tier: cache.tier, message: "Using cached validation (offline)" };
    }

    return { valid: false, tier: null, message: `Network error: ${message}` };
  }
}

/**
 * Get the built-in validation URL (for diagnostics/testing). `deactivate` builds
 * its URL from it, so it never follows GITMEM_LICENSE_URL.
 */
export function getValidationUrl(): string {
  return VALIDATION_URL;
}
