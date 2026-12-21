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

export interface AiProviderConfig {
  id: string;
  name: string;
  /** OpenAI-compatible API root, e.g. https://api.openai.com/v1 */
  baseUrl: string;
  model: string;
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
