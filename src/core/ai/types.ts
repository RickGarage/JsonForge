/**
 * Shared types of the AI subsystem.
 *
 * Kept free of DOM and Electron imports: the same code runs in the renderer,
 * in the Electron main process (where API keys live) and in the Node test
 * runner.
 */

export type AiRole = "system" | "user" | "assistant" | "tool";

export interface AiToolCall {
  id: string;
  name: string;
  /** Arguments as the model sent them, already JSON-parsed when possible. */
  arguments: unknown;
  /** Set when the model sent arguments that are not valid JSON. */
  parseError?: string;
}

export interface AiMessage {
  role: AiRole;
  content: string | null;
  /** Assistant tool requests. */
  toolCalls?: AiToolCall[];
  /** Set on `tool` messages: which call this is the result of. */
  toolCallId?: string;
  /** Set on `tool` messages: the tool name, for UI display. */
  name?: string;
  /** Why a message is in the conversation - drives the UI badge. */
  kind?: "user" | "assistant" | "tool-result" | "system";
}

export interface AiToolDefinition {
  name: string;
  description: string;
  /** JSON Schema of the object the tool accepts. */
  parameters: Record<string, unknown>;
}

export type ProxyMode = "direct" | "system" | "http" | "https" | "socks5" | "socks4";

export interface AiProviderConfig {
  id: string;
  name: string;
  /** OpenAI-compatible API root, e.g. https://api.openai.com/v1 */
  baseUrl: string;
  model: string;
  /**
   * Per-provider proxy URL, e.g. `socks5://127.0.0.1:20170` or
   * `http://user:pass@proxy.example:8080`. Empty/undefined means a direct
   * connection. Honoured only by the Electron transport (an isolated
   * `session` per provider); the web build cannot route fetches through a
   * proxy, so the field is kept there for information only.
   */
  proxyUrl?: string;
  /** Ask the provider for a final usage chunk on streaming requests (default true). */
  requestStreamUsage?: boolean;
  /** Optional user/catalog pricing (USD per 1M tokens) for cost estimates. */
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  /**
   * API key. Only ever held in the renderer for the web build (session only);
   * in Electron the key stays in the main process and is stripped by the
   * bridge before the config reaches the renderer.
   */
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** Extra request headers for gateways that need routing keys. */
  extraHeaders?: Record<string, string>;
  /** Request path relative to baseUrl, default "chat/completions". */
  chatPath?: string;
  /** Reserved for future provider protocols; only openai-compatible exists. */
  protocol?: "openai-compatible";
  /**
   * Verified per-model capability profile (filled by the Agent
   * compatibility test). Absent = unknown; capabilities are never assumed
   * from the provider preset alone because they vary per model/account.
   */
  capabilities?: import("./providers/TokenRouter").ModelCapabilityProfile;
  /** Epoch ms of the last Agent compatibility test for this configuration. */
  lastCompatibilityTestAt?: number;
}

/** Provider as the renderer sees it: never carries the API key in Electron. */
export interface AiProviderInfo extends Omit<AiProviderConfig, "apiKey"> {
  hasApiKey: boolean;
  /** True when the key is protected by the OS keychain (Electron safeStorage). */
  secure: boolean;
  /**
   * Proxy URL with any password redacted (`socks5://user:***@host:port`);
   * undefined when the provider connects directly. In Electron the real
   * credentials never leave the main process.
   */
  proxyUrl?: string;
  /** Derived proxy mode for the settings UI ("direct" when no proxyUrl). */
  proxyMode: ProxyMode;
  /**
   * Non-reversible fingerprint of (baseUrl + API key) used ONLY to group
   * duplicated provider configurations that target the same account, so the
   * rate-limit manager enforces one shared concurrency budget. Never the
   * key itself; safe to display/log as an opaque group id.
   */
  credentialFingerprint?: string;
}

export interface AiProviderStoreState {
  providers: AiProviderInfo[];
  activeId: string | null;
  /** How keys are stored in this build, for the settings UI to explain. */
  credentialStorage: "safeStorage" | "session";
  secureStorageAvailable: boolean;
  /** Electron safeStorage backend on Linux (gnome_libsecret, basic_text, ...). */
  storageBackend?: string;
  /** Human-readable explanation of the storage mode, shown in settings. */
  storageDescription?: string;
}

export interface AiChatRequestMessage {
  role: AiRole;
  content: string | null;
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>;
  toolCallId?: string;
}

export interface AiChatRequest {
  messages: AiChatRequestMessage[];
  tools: AiToolDefinition[];
  temperature?: number;
  maxTokens?: number;
}

/** Provider-confirmed token usage for one request (from a usage chunk). */
export interface AiTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export type AiStreamEvent =
  | { type: "text-delta"; delta: string }
  | { type: "tool-calls"; calls: AiToolCall[] }
  | { type: "done"; finishReason: string | null }
  | {
      type: "error";
      message: string;
      /** HTTP status when the provider rejected the request. */
      status?: number;
      /** Machine category for UI/retry handling (set by the reliability layer). */
      category?: ProviderErrorCategory;
      /** Provider-supplied Retry-After (ms) when present. */
      retryAfterMs?: number;
      /** True when nothing was streamed/executed yet, so replaying is safe. */
      safeToReplay?: boolean;
    }
  | { type: "status"; message: string }
  /** Response metadata observed before streaming (status + rate-limit headers). */
  | { type: "meta"; status: number; headers: Record<string, string> }
  /** Provider-confirmed usage chunk (stream_options.include_usage). */
  | { type: "usage"; usage: AiTokenUsage }
  /** Reliability layer: an automatic retry is scheduled (same provider/model/proxy). */
  | {
      type: "retry-status";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      category: ProviderErrorCategory;
      message: string;
    };

export interface AiConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  /** Text returned by the model for the probe request, when any. */
  reply?: string;
  /** HTTP status when the probe was rejected by the provider. */
  status?: number;
  /** Machine failure category (reliability layer). */
  category?: ProviderErrorCategory;
  /** Provider Retry-After when present. */
  retryAfterMs?: number;
  /** Response headers observed (rate-limit metadata), when available. */
  headers?: Record<string, string>;
}

// ------------------------------------------------------------- reliability

/**
 * Request priorities for the central scheduler. Lower runs first.
 * 1 = active agent task, 2 = tool-result continuation, 3 = user-initiated
 * retry, 4 = background connection test, 5 = nonessential background work.
 */
export type RequestPriority = 1 | 2 | 3 | 4 | 5;

export const REQUEST_PRIORITY = {
  agentTask: 1,
  toolContinuation: 2,
  userRetry: 3,
  connectionTest: 4,
  background: 5
} as const satisfies Record<string, RequestPriority>;

/** Coarse provider-error categories driving retry/UI behaviour. */
export type ProviderErrorCategory =
  | "throttled" // 429 temporary rate limiting - respect cooldown, retry
  | "billing" // 402 / budget / balance / credit exhaustion - stop + notify
  | "auth" // 401 - credentials need fixing
  | "permission" // 403 - authorization restrictions
  | "not-found" // 404 - endpoint/model missing
  | "invalid-request" // 400/422 - payload problem, do not blindly retry
  | "server" // 408/425/5xx - bounded retry
  | "network" // timeout/reset/DNS - bounded retry when safe
  | "cancelled"
  | "protocol"; // malformed/unexpected provider behaviour

export interface ReliabilitySettings {
  /** Request scheduling. */
  concurrencyMode: "auto" | "manual";
  /** Manual mode: fixed max concurrent requests per account. */
  manualMaxConcurrent: number;
  /** Auto mode ceiling (AIMD never exceeds this). */
  autoMaxConcurrent: number;
  /** Hard cap on total in-flight requests across all providers. */
  globalMaxConcurrent: number;
  /** How long a queued request may wait before it fails with a clear error. */
  queueTimeoutMs: number;
  /** Retry. */
  autoRetryEnabled: boolean;
  /** Total attempts including the original (default 3). */
  maxAttempts: number;
  /** Exponential backoff base + cap. */
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  /** Waits longer than this are deferred to a manual retry instead of auto-sleeping. */
  deferAfterMs: number;
  /** Context optimization. */
  contextCompactionEnabled: boolean;
  /** Estimated-token threshold above which older history is compacted. */
  contextCompactAtTokens: number;
  /** Estimated-token size at which the UI warns about context. */
  contextWarningTokens: number;
  /** Agent limits. */
  maxTurns: number;
  maxToolCallsPerTask: number;
  /** Budgets (0 = unlimited). Estimated tokens are used unless provider-confirmed usage arrived. */
  taskTokenBudget: number;
  dailyTokenBudget: number;
  /** Fraction (0..1) of a budget at which to warn once. */
  budgetWarningRatio: number;
}

export const DEFAULT_RELIABILITY_SETTINGS: ReliabilitySettings = {
  concurrencyMode: "auto",
  manualMaxConcurrent: 2,
  autoMaxConcurrent: 4,
  globalMaxConcurrent: 8,
  queueTimeoutMs: 120_000,
  autoRetryEnabled: true,
  maxAttempts: 3,
  retryBaseDelayMs: 800,
  retryMaxDelayMs: 30_000,
  deferAfterMs: 60_000,
  contextCompactionEnabled: true,
  contextCompactAtTokens: 90_000,
  contextWarningTokens: 60_000,
  maxTurns: 24,
  maxToolCallsPerTask: 200,
  taskTokenBudget: 0,
  dailyTokenBudget: 0,
  budgetWarningRatio: 0.8
};

/** Merges a partial (possibly persisted/older) settings object over defaults. */
export function resolveReliabilitySettings(partial?: Partial<ReliabilitySettings> | null): ReliabilitySettings {
  const merged: ReliabilitySettings = { ...DEFAULT_RELIABILITY_SETTINGS };
  if (!partial) return merged;
  for (const key of Object.keys(DEFAULT_RELIABILITY_SETTINGS) as Array<keyof ReliabilitySettings>) {
    const value = partial[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) continue;
    (merged as unknown as Record<string, unknown>)[key] = value;
  }
  merged.maxAttempts = Math.max(1, Math.min(6, Math.round(merged.maxAttempts)));
  merged.manualMaxConcurrent = Math.max(1, Math.min(16, Math.round(merged.manualMaxConcurrent)));
  merged.autoMaxConcurrent = Math.max(1, Math.min(16, Math.round(merged.autoMaxConcurrent)));
  merged.globalMaxConcurrent = Math.max(1, Math.min(32, Math.round(merged.globalMaxConcurrent)));
  merged.maxTurns = Math.max(1, Math.min(200, Math.round(merged.maxTurns)));
  merged.budgetWarningRatio = Math.max(0.05, Math.min(1, merged.budgetWarningRatio));
  if (merged.retryMaxDelayMs < merged.retryBaseDelayMs) merged.retryMaxDelayMs = merged.retryBaseDelayMs;
  return merged;
}

/**
 * Stable, non-reversible grouping fingerprint for a provider's
 * (baseUrl, credential) pair. Used by the rate-limit manager so duplicated
 * provider entries for the same account share one concurrency budget.
 * FNV-1a - a grouping hint, not a security boundary; the secret itself is
 * never stored in or derived from this.
 */
export function credentialFingerprint(baseUrl: string, secret: string | undefined): string {
  const input = `${baseUrl.trim()} ${secret ?? ""}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export type AiErrorKind =
  | "config"
  | "auth"
  | "network"
  | "timeout"
  | "cancelled"
  | "rate-limit"
  | "server"
  | "protocol";

export class AiProviderError extends Error {
  public readonly kind: AiErrorKind;
  public readonly status?: number;
  public readonly retryable: boolean;

  public constructor(kind: AiErrorKind, message: string, options: { status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = "AiProviderError";
    this.kind = kind;
    this.status = options.status;
    this.retryable = options.retryable ?? (kind === "network" || kind === "timeout" || kind === "rate-limit" || kind === "server");
  }
}

/** Turns any thrown value into a message safe to show in the chat panel. */
export function describeAiError(error: unknown): string {
  if (error instanceof AiProviderError) return error.message;
  if (error instanceof Error) {
    if (error.name === "AbortError") return "Request cancelled.";
    return error.message;
  }
  return String(error);
}

/** Normalises a user-supplied base URL; throws on anything unusable. */
export function normalizeBaseUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new AiProviderError("config", "API base URL is required.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AiProviderError("config", `API base URL is not a valid URL: ${trimmed}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AiProviderError("config", "API base URL must start with http:// or https://");
  }
  return url.toString().replace(/\/+$/, "");
}

// -------------------------------------------------------------------- proxy

const PROXY_SCHEMES: Record<string, Exclude<ProxyMode, "direct" | "system">> = {
  "http:": "http",
  "https:": "https",
  "socks5:": "socks5",
  "socks4:": "socks4"
};

/** Proxy mode implied by a (possibly empty) proxy URL. */
export function proxyModeOf(proxyUrl: string | undefined | null): ProxyMode {
  if (!proxyUrl?.trim()) return "direct";
  try {
    return PROXY_SCHEMES[new URL(proxyUrl.trim()).protocol] ?? "direct";
  } catch {
    return "direct";
  }
}

export interface ParsedProxyUrl {
  /** Normalised URL without the password (scheme://[user@]host:port). */
  url: string;
  mode: Exclude<ProxyMode, "direct" | "system">;
  username?: string;
  password?: string;
  host: string;
  port: number;
}

/**
 * Validates and normalises a user-supplied proxy URL. Accepts http, https,
 * socks5 and socks4 (e.g. `socks5://127.0.0.1:20170`); throws a config error
 * with a readable message otherwise. The returned `url` never contains the
 * password - credentials are returned separately so callers can store them
 * through the secure credential path.
 *
 * NOTE: parsing is scheme-generic. Whether the *desktop* networking stack
 * (Chromium via Electron) can actually honour the URL is a separate question
 * - see {@link assertProxySupportedByPlatform}. In particular Chromium's
 * SOCKS4/SOCKS5 support is unauthenticated.
 */
export function parseProxyUrl(input: string): ParsedProxyUrl {
  const trimmed = input.trim();
  if (!trimmed) throw new AiProviderError("config", "Proxy URL is required.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AiProviderError("config", `Proxy URL is not a valid URL: ${trimmed}`);
  }
  const mode = PROXY_SCHEMES[url.protocol];
  if (!mode) {
    throw new AiProviderError(
      "config",
      `Proxy URL scheme must be http://, https://, socks5:// or socks4:// (got ${url.protocol}//).`
    );
  }
  if (!url.hostname) throw new AiProviderError("config", "Proxy URL must include a host, e.g. socks5://127.0.0.1:20170.");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AiProviderError("config", `Proxy port is out of range: ${url.port}`);
  }
  const clean = new URL(url.toString());
  clean.password = "";
  if (!url.port) clean.port = String(port);
  return {
    url: clean.toString().replace(/\/+$/, ""),
    mode,
    username: url.username ? safeDecode(url.username) : undefined,
    password: url.password ? safeDecode(url.password) : undefined,
    host: url.hostname,
    port
  };
}

/**
 * Throws when the desktop app cannot honour this proxy URL, with a message
 * the user can act on. Enforced both when saving provider settings in the
 * renderer and again in the Electron main process before any request is
 * sent (defence in depth - a stored config predating this check must fail
 * loudly here, never silently connect without/with the wrong proxy).
 *
 * Chromium (and therefore Electron's `session.setProxy()`) supports
 * unauthenticated SOCKS4/SOCKS5 and HTTP/HTTPS proxies with credentials via
 * the `login` event. It does NOT support SOCKS username/password
 * authentication, so an authenticated SOCKS URL is rejected instead of
 * being quietly downgraded.
 */
export function assertProxySupportedByPlatform(proxyUrl: string | undefined | null): void {
  if (!proxyUrl?.trim()) return;
  const parsed = parseProxyUrl(proxyUrl);
  if (parsed.password === "***") {
    // A redacted password must never reach the network layer.
    throw new AiProviderError(
      "config",
      "The proxy URL still contains a redacted password (***). Re-enter the proxy password so it can be stored securely, then save again."
    );
  }
  if (
    (parsed.mode === "socks5" || parsed.mode === "socks4") &&
    (parsed.username !== undefined || parsed.password !== undefined)
  ) {
    throw new AiProviderError(
      "config",
      "SOCKS proxy authentication is not supported: the desktop networking stack (Chromium SOCKS) is unauthenticated. " +
        "Use an unauthenticated socks5:// URL without credentials (e.g. socks5://127.0.0.1:20170), " +
        "or use an http:// proxy URL with credentials."
    );
  }
}

/** Validates a proxy URL and returns its normalised form (with credentials). */
export function normalizeProxyUrl(input: string): string {
  const parsed = parseProxyUrl(input);
  return rebuildProxyUrl(parsed);
}

/** Reassembles a full proxy URL (including credentials) from its parts. */
export function rebuildProxyUrl(parsed: ParsedProxyUrl): string {
  const url = new URL(parsed.url);
  if (parsed.username) url.username = parsed.username;
  if (parsed.password) url.password = parsed.password;
  return url.toString().replace(/\/+$/, "");
}

/**
 * Proxy URL safe to show in the UI and in error messages: the password (if
 * any) is replaced by `***`. Usernames stay visible so the user can tell
 * which proxy is configured.
 */
export function redactProxyUrl(proxyUrl: string | undefined | null): string | undefined {
  if (!proxyUrl?.trim()) return undefined;
  try {
    const url = new URL(proxyUrl.trim());
    if (url.password) url.password = "***";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/** True when the URL carries the `***` redaction written by `redactProxyUrl`. */
export function isRedactedProxyUrl(proxyUrl: string | undefined | null): boolean {
  if (!proxyUrl) return false;
  try {
    return new URL(proxyUrl).password === "***";
  } catch {
    return false;
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
