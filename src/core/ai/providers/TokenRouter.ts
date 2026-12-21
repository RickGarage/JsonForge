/**
 * TokenRouter provider preset.
 *
 * TokenRouter (https://www.tokenrouter.com) is a third-party unified API
 * gateway with an OpenAI-compatible chat-completions endpoint. JsonForge
 * treats it as a first-class built-in preset - it is NOT a fallback target:
 * selecting it is an explicit user configuration choice, exactly like any
 * other provider, and retries always reuse the same configured provider.
 *
 * Facts / non-facts:
 * - Base URL `https://api.tokenrouter.com/v1`, `Authorization: Bearer <key>`
 *   (handled by the generic OpenAI-compatible client), model IDs are
 *   gateway-style, typically `<upstream>/<model>` (e.g.
 *   `deepseek/deepseek-v4.1-flash-1214-free`).
 * - The official model catalog lives at https://www.tokenrouter.com/models
 *   and changes over time. JsonForge therefore NEVER hardcodes an assumed
 *   available-model list as truth: the catalog below is a small set of
 *   example IDs taken from that page, and the model field is free text so
 *   users can enter any current ID. No pricing/limits are invented here -
 *   cost estimates only use pricing the user (or catalog) explicitly put
 *   on the provider config.
 * - There is no officially documented dynamic model-discovery endpoint
 *   assumed by JsonForge; do not add one without upstream documentation.
 *
 * Per-model capabilities (streaming/tool-calling/usage/context) vary by
 * model and account, so they are verified per model with the Agent
 * compatibility test (see TokenRouterCompatibility.ts) rather than assumed.
 */
import type { AiProviderConfig } from "../types";

export const TOKENROUTER_BASE_URL = "https://api.tokenrouter.com/v1";
export const TOKENROUTER_MODELS_URL = "https://www.tokenrouter.com/models";
export const TOKENROUTER_DOCS_URL = "https://www.tokenrouter.com/docs/tokenrouter-feature-guide/";

/** Per-model capability profile, filled in by real compatibility tests. */
export interface ModelCapabilityProfile {
  streaming?: boolean;
  toolCalling?: boolean;
  /** Model actually continued a conversation after a tool result. */
  multiRoundTools?: boolean;
  /** Provider emitted a usage chunk when stream_options.include_usage was set. */
  usageReporting?: boolean;
  structuredOutput?: boolean;
  cancellation?: boolean;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  /** Epoch ms of the test that produced this profile. */
  testedAt?: number;
  /** True only when the Agent compatibility test fully passed for this model. */
  agentCompatible?: boolean;
  notes?: string[];
}

export interface TokenRouterModelInfo {
  /** Full gateway model ID to paste into the model field. */
  id: string;
  /** Display name (catalog or derived). */
  name: string;
  /** Upstream prefix before the first `/` (e.g. `deepseek`). */
  upstream: string;
  /** USD per 1M tokens when officially catalogued AND recorded here; otherwise undefined. */
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  contextWindowTokens?: number;
  /** True for entries verified against the official catalog page. */
  catalogVerified?: boolean;
}

/**
 * Example entries from the official models page at implementation time.
 * Deliberately minimal: pricing/context are omitted unless certain, and
 * the UI always offers free-text model IDs plus a link to the live catalog.
 */
export const TOKENROUTER_MODEL_CATALOG: TokenRouterModelInfo[] = [
  { id: "deepseek/deepseek-v4.1-flash-1214-free", name: "DeepSeek V4.1 Flash (free)", upstream: "deepseek", catalogVerified: true },
  { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", upstream: "moonshotai", catalogVerified: true },
  { id: "z-ai/glm-5.3", name: "GLM-5.3", upstream: "z-ai", catalogVerified: true },
  { id: "google/gemini-helium", name: "Gemini Helium", upstream: "google", catalogVerified: true },
  { id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra", upstream: "openai", catalogVerified: true },
  { id: "qwen/qwen3.8-max", name: "Qwen3.8 Max", upstream: "qwen", catalogVerified: true }
];

/** Builds display info for any model ID (catalog hit or derived from the ID). */
export function tokenRouterModelInfo(modelId: string): TokenRouterModelInfo {
  const id = modelId.trim();
  const known = TOKENROUTER_MODEL_CATALOG.find(m => m.id === id);
  if (known) return known;
  const slash = id.indexOf("/");
  const upstream = slash > 0 ? id.slice(0, slash) : "";
  const name = slash > 0 ? id.slice(slash + 1) : id;
  return { id, name: name || id, upstream };
}

/** True when a config points at TokenRouter's official API host. */
export function isTokenRouterConfig(config: Pick<AiProviderConfig, "baseUrl">): boolean {
  try {
    const url = new URL(config.baseUrl);
    return url.hostname === "api.tokenrouter.com" || url.hostname === "tokenrouter.com";
  } catch {
    return false;
  }
}

/** Default field values for a new TokenRouter provider entry (no key). */
export function tokenRouterProviderDefaults(): Pick<AiProviderConfig, "name" | "baseUrl" | "requestStreamUsage"> {
  return {
    name: "TokenRouter",
    baseUrl: TOKENROUTER_BASE_URL,
    requestStreamUsage: true
  };
}

/**
 * Applies catalog pricing to a config when (and only when) the catalog
 * entry carries pricing. Returns a new config; never mutates.
 */
export function withCatalogPricing(config: AiProviderConfig): AiProviderConfig {
  if (!isTokenRouterConfig(config)) return config;
  const info = tokenRouterModelInfo(config.model ?? "");
  if (info.inputPricePer1M === undefined && info.outputPricePer1M === undefined) return config;
  return {
    ...config,
    inputPricePer1M: config.inputPricePer1M ?? info.inputPricePer1M,
    outputPricePer1M: config.outputPricePer1M ?? info.outputPricePer1M
  };
}
