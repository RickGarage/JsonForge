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

export type AiStreamEvent =
  | { type: "text-delta"; delta: string }
  | { type: "tool-calls"; calls: AiToolCall[] }
  | { type: "done"; finishReason: string | null }
  | { type: "error"; message: string }
  | { type: "status"; message: string };

export interface AiConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  /** Text returned by the model for the probe request, when any. */
  reply?: string;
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
