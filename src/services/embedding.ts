/**
 * Embedding Service — Multi-provider embedding abstraction
 *
 * Generates text embeddings for semantic search using multiple providers.
 * Auto-detects provider from available API keys.
 *
 * Provider detection (in priority order):
 *   GITMEM_EMBEDDING_PROVIDER=openai|openrouter|ollama — force provider
 *   OPENAI_API_KEY → OpenAI (text-embedding-3-small via api.openai.com, or OPENAI_BASE_URL)
 *   OPENROUTER_API_KEY → OpenRouter (text-embedding-3-small via openrouter.ai, or
 *     OPENROUTER_BASE_URL)
 *     An unusable base URL or key file turns embeddings off; it does not fall
 *     through to the next provider.
 *   OLLAMA_URL → Ollama local (nomic-embed-text, 768-dim — requires pgvector dimension match)
 *
 * If no provider is configured, embed() returns null (graceful degradation).
 * Records stored without embeddings can still be retrieved by ID/filters,
 * but won't appear in semantic search results.
 */

import {
  findSecret,
  getOpenAiUrl,
  getOpenRouterUrl,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENROUTER_BASE_URL,
} from "./license.js";
import type { SecretLookup } from "./license.js";

// Default embedding dimensions per provider
const OPENAI_EMBEDDING_DIM = 1536;
const OLLAMA_DEFAULT_DIM = 768;

// Model configuration
const OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
const OPENROUTER_EMBEDDING_MODEL = "openai/text-embedding-3-small";
const OLLAMA_EMBEDDING_MODEL = "nomic-embed-text";

// The OpenAI and OpenRouter URLs come from license.ts (OPENAI_BASE_URL, OPENROUTER_BASE_URL).
const DEFAULT_OLLAMA_URL = "http://localhost:11434";

export type EmbeddingProvider = "openai" | "openrouter" | "ollama" | "none";

interface EmbeddingConfig {
  provider: EmbeddingProvider;
  apiUrl: string;
  apiKey: string;
  model: string;
  expectedDim: number;
  /** Provider "none" only: why, when something was set up but cannot be used. */
  offReason?: string;
  /** Provider "none" only: the provider that has a key but is off. */
  requested?: EmbeddingProvider;
}

/**
 * Normalize a vector to unit length
 */
function normalize(vec: number[]): number[] {
  let magnitude = 0;
  for (const v of vec) {
    magnitude += v * v;
  }
  magnitude = Math.sqrt(magnitude);

  if (magnitude === 0) return vec;

  return vec.map((v) => v / magnitude);
}

/** No provider. `requested` is the one that was set up, `offReason` why it is not used. Never a value. */
function off(offReason?: string, requested?: EmbeddingProvider): EmbeddingConfig {
  return { provider: "none", apiUrl: "", apiKey: "", model: "", expectedDim: 0, offReason, requested };
}

/**
 * OpenAI or OpenRouter with the key that was found, or off when its key file or
 * its base URL is unusable (both already warned). Off is final: the next provider
 * is never tried, because the user set this one up, and Ollama's 768-dim vectors
 * would mix with 1536-dim ones in the same store.
 */
function keyedProvider(provider: "openai" | "openrouter", key: SecretLookup): EmbeddingConfig {
  if (key.source === "unusable") return off(`${key.variable} is not usable`, provider);

  const apiUrl = provider === "openai" ? getOpenAiUrl("embeddings") : getOpenRouterUrl("embeddings");
  if (!apiUrl) return off(`${provider === "openai" ? "OPENAI" : "OPENROUTER"}_BASE_URL is not usable`, provider);

  return {
    provider,
    apiUrl,
    apiKey: key.value,
    model: provider === "openai" ? OPENAI_EMBEDDING_MODEL : OPENROUTER_EMBEDDING_MODEL,
    expectedDim: OPENAI_EMBEDDING_DIM,
  };
}

function ollamaProvider(): EmbeddingConfig {
  return {
    provider: "ollama",
    apiUrl: `${process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL}/api/embed`,
    apiKey: "",
    model: process.env.GITMEM_OLLAMA_MODEL || OLLAMA_EMBEDDING_MODEL,
    expectedDim: parseInt(process.env.GITMEM_EMBEDDING_DIM || String(OLLAMA_DEFAULT_DIM), 10),
  };
}

/**
 * Detect the best available embedding provider from environment. Keys are resolved
 * by findSecret (license.ts), so the OpenRouter key `activate` saved counts too.
 */
export function detectProvider(): EmbeddingConfig {
  const forced = process.env.GITMEM_EMBEDDING_PROVIDER?.toLowerCase();

  // Forced provider
  if (forced && forced !== "auto") {
    switch (forced) {
      case "openai": {
        const key = findSecret("OPENAI_API_KEY");
        if (key.source === "none") {
          console.warn("[embedding] GITMEM_EMBEDDING_PROVIDER=openai but OPENAI_API_KEY not set");
          return off("GITMEM_EMBEDDING_PROVIDER is openai but OPENAI_API_KEY is not set");
        }
        return keyedProvider("openai", key);
      }
      case "openrouter": {
        const key = findSecret("OPENROUTER_API_KEY");
        if (key.source === "none") {
          console.warn("[embedding] GITMEM_EMBEDDING_PROVIDER=openrouter but no OpenRouter key found (env or config.json)");
          return off("GITMEM_EMBEDDING_PROVIDER is openrouter but no OpenRouter key was found");
        }
        return keyedProvider("openrouter", key);
      }
      case "ollama":
        return ollamaProvider();
      default:
        console.warn(`[embedding] Unknown provider: ${forced}`);
        return off("GITMEM_EMBEDDING_PROVIDER is not openai, openrouter, ollama or auto");
    }
  }

  // Auto-detect from available keys (priority: OpenAI > OpenRouter > Ollama)
  const openaiKey = findSecret("OPENAI_API_KEY");
  if (openaiKey.source !== "none") return keyedProvider("openai", openaiKey);

  const openrouterKey = findSecret("OPENROUTER_API_KEY");
  if (openrouterKey.source !== "none") return keyedProvider("openrouter", openrouterKey);

  if (process.env.OLLAMA_URL) return ollamaProvider();

  return off();
}

const DEFAULT_API_URLS: Record<Exclude<EmbeddingProvider, "none">, string> = {
  openai: `${DEFAULT_OPENAI_BASE_URL}/embeddings`,
  openrouter: `${DEFAULT_OPENROUTER_BASE_URL}/embeddings`,
  ollama: `${DEFAULT_OLLAMA_URL}/api/embed`,
};

/**
 * Where the provider's requests go when that is not its default, as an origin only:
 * a username, password, path or query may hold a secret.
 */
function customOrigin(config: EmbeddingConfig): string | undefined {
  if (config.provider === "none" || config.apiUrl === DEFAULT_API_URLS[config.provider]) return undefined;
  try {
    const url = new URL(config.apiUrl);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  } catch {
    // OLLAMA_URL is not validated
  }
  return "not an http(s) URL";
}

// Cached config (loaded once per process)
let _config: EmbeddingConfig | null = null;

/**
 * Get the current embedding configuration (cached)
 */
export function getEmbeddingConfig(): EmbeddingConfig {
  if (!_config) {
    _config = detectProvider();
    if (_config.provider !== "none") {
      const base = customOrigin(_config);
      const baseNote = base ? `, base: ${base}` : "";
      console.error(`[embedding] Provider: ${_config.provider} (model: ${_config.model}, dim: ${_config.expectedDim}${baseNote})`);
    } else {
      console.error(`[embedding] ${_config.offReason ?? "No embedding provider configured"} — scars will be stored without embeddings`);
    }
  }
  return _config;
}

/** The provider state the `health` tool reports. Holds no key and no full URL. */
export interface EmbeddingState {
  provider: EmbeddingProvider;
  model?: string;
  dimensions?: number;
  /** Origin only, and only when it is not the provider's default. */
  base?: string;
  /** Why there is no provider. */
  off_reason?: string;
}

export function getEmbeddingState(): EmbeddingState {
  const config = getEmbeddingConfig();
  if (config.provider === "none") {
    return { provider: "none", off_reason: config.offReason ?? "no provider is configured" };
  }
  const base = customOrigin(config);
  return {
    provider: config.provider,
    model: config.model,
    dimensions: config.expectedDim,
    ...(base && { base }),
  };
}

/** The `health` line for the embedding provider. */
export function formatEmbeddingLine(state: EmbeddingState): string {
  if (state.provider === "none") return `Embeddings: off: ${state.off_reason}`;
  return `Embeddings: ${state.provider} (${state.model}, ${state.dimensions} dimensions${state.base ? `, base ${state.base}` : ""})`;
}

/**
 * Reset cached config (for testing)
 */
export function resetEmbeddingConfig(): void {
  _config = null;
}

/**
 * Generate an embedding for text using OpenAI-compatible API (OpenAI or OpenRouter)
 */
async function embedOpenAI(text: string, config: EmbeddingConfig): Promise<number[]> {
  const response = await fetch(config.apiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: config.model,
      input: text,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`${config.provider} embedding error (${response.status}): ${errorText}`);
  }

  const data = (await response.json()) as {
    data?: Array<{ embedding: number[] }>;
  };

  if (!data.data || data.data.length === 0) {
    throw new Error(`No embedding data in ${config.provider} response`);
  }

  return data.data[0].embedding;
}

/**
 * Generate an embedding using Ollama local API
 */
async function embedOllama(text: string, config: EmbeddingConfig): Promise<number[]> {
  const response = await fetch(config.apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: config.model,
      input: text,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Ollama embedding error (${response.status}): ${errorText}`);
  }

  const data = (await response.json()) as {
    embeddings?: number[][];
  };

  if (!data.embeddings || data.embeddings.length === 0) {
    throw new Error("No embedding data in Ollama response");
  }

  return data.embeddings[0];
}

/**
 * Generate an embedding for the given text.
 *
 * Returns normalized embedding vector, or null if no provider is configured.
 * Throws on API errors (network, auth, rate limit).
 */
export async function embed(text: string): Promise<number[] | null> {
  const config = getEmbeddingConfig();

  if (config.provider === "none") {
    return null;
  }

  let raw: number[];

  switch (config.provider) {
    case "openai":
    case "openrouter":
      raw = await embedOpenAI(text, config);
      break;
    case "ollama":
      raw = await embedOllama(text, config);
      break;
    default:
      return null;
  }

  // Validate dimensions
  if (raw.length !== config.expectedDim) {
    console.warn(
      `[embedding] Unexpected dimensions: got ${raw.length}, expected ${config.expectedDim}`
    );
    // Don't throw — store what we got, let pgvector validate
  }

  return normalize(raw);
}

/**
 * Get the expected embedding dimension for the current provider.
 * Returns 0 if no provider configured.
 */
export function getEmbeddingDim(): number {
  return getEmbeddingConfig().expectedDim;
}

/**
 * Check if embedding generation is available.
 */
export function isEmbeddingAvailable(): boolean {
  return getEmbeddingConfig().provider !== "none";
}

/**
 * Get the current provider name.
 */
export function getProviderName(): EmbeddingProvider {
  return getEmbeddingConfig().provider;
}
