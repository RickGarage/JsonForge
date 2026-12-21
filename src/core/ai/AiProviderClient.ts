/**
 * OpenAI-compatible chat completions client with streaming + function calling.
 *
 * Works in any runtime that has `fetch` and `TextDecoder` - the browser
 * renderer, the Electron main process and Node test runners all qualify. No
 * DOM APIs are used, and the API key never appears in any thrown error.
 */
import { SseParser } from "./SseParser";
import { parseRetryAfterMs } from "./reliability/RetryManager";
import {
  AiChatRequest,
  AiChatRequestMessage,
  AiConnectionTestResult,
  AiProviderConfig,
  AiProviderError,
  AiStreamEvent,
  AiTokenUsage,
  AiToolCall,
  normalizeBaseUrl,
  parseProxyUrl,
  redactProxyUrl
} from "./types";

const DEFAULT_TIMEOUT_MS = 90_000;
/** How long to wait for the first byte before giving up. */
const CONNECT_TIMEOUT_MS = 30_000;

interface WireToolCall {
  id?: string;
  type?: string;
  index?: number;
  function?: { name?: string; arguments?: string };
}

interface WireChoiceDelta {
  role?: string;
  content?: string | null;
  tool_calls?: WireToolCall[];
}

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface WireChunk {
  usage?: WireUsage;
  choices?: Array<{ delta?: WireChoiceDelta; message?: WireChoiceDelta; finish_reason?: string | null }>;
  error?: { message?: string; type?: string; code?: string | number };
}

function toTokenUsage(wire: WireUsage | undefined): AiTokenUsage | undefined {
  if (!wire) return undefined;
  const usage: AiTokenUsage = {};
  if (typeof wire.prompt_tokens === "number") usage.promptTokens = wire.prompt_tokens;
  if (typeof wire.completion_tokens === "number") usage.completionTokens = wire.completion_tokens;
  if (typeof wire.total_tokens === "number") usage.totalTokens = wire.total_tokens;
  return usage.promptTokens === undefined && usage.completionTokens === undefined && usage.totalTokens === undefined ? undefined : usage;
}

/** Snapshot of response headers (lower-cased names) for the reliability layer. */
function headersRecord(response: Response): Record<string, string> {
  const out: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

/** Builds the wire body for a chat request. */
export function buildChatRequestBody(
  config: AiProviderConfig,
  request: AiChatRequest,
  stream: boolean
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: config.model,
    stream,
    messages: request.messages.map(serializeMessage)
  };
  if (request.tools.length > 0) {
    body["tools"] = request.tools.map(tool => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters }
    }));
    body["tool_choice"] = "auto";
  }
  // Ask for a final usage chunk on streams when the provider config allows
  // it (OpenAI-standard; providers that ignore it simply omit usage).
  if (stream && config.requestStreamUsage !== false) {
    body["stream_options"] = { include_usage: true };
  }
  const temperature = request.temperature ?? config.temperature;
  if (typeof temperature === "number" && Number.isFinite(temperature)) body["temperature"] = temperature;
  const maxTokens = request.maxTokens ?? config.maxTokens;
  if (typeof maxTokens === "number" && maxTokens > 0) body["max_tokens"] = maxTokens;
  return body;
}

function serializeMessage(message: AiChatRequestMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: message.role, content: message.content ?? "" };
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    out["content"] = message.content ?? null;
    out["tool_calls"] = message.toolCalls.map(call => ({
      id: call.id,
      type: "function",
      function: {
        name: call.name,
        arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {})
      }
    }));
  }
  if (message.role === "tool") {
    out["tool_call_id"] = message.toolCallId ?? "";
    out["content"] = typeof message.content === "string" ? message.content : "";
  }
  return out;
}

function endpoint(config: AiProviderConfig): string {
  const base = normalizeBaseUrl(config.baseUrl);
  const path = (config.chatPath ?? "chat/completions").replace(/^\/+/, "");
  if (base.endsWith("/" + path) || base.endsWith(path)) return base;
  return `${base}/${path}`;
}

function headersFor(config: AiProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json"
  };
  const key = config.apiKey?.trim();
  if (key) headers["Authorization"] = `Bearer ${key}`;
  for (const [name, value] of Object.entries(config.extraHeaders ?? {})) {
    if (name && value) headers[name] = value;
  }
  return headers;
}

/** Combines the caller's signal with an inactivity timeout. */
function linkedController(external: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  touch(): void;
  dispose(): void;
  timedOut(): boolean;
  cancelled(): boolean;
} {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wasTimeout = false;
  let wasCancelled = false;

  const arm = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      wasTimeout = true;
      controller.abort();
    }, ms);
  };
  arm(Math.min(timeoutMs, CONNECT_TIMEOUT_MS));

  const onExternal = () => {
    wasCancelled = true;
    controller.abort();
  };
  if (external) {
    if (external.aborted) onExternal();
    else external.addEventListener("abort", onExternal, { once: true });
  }

  return {
    signal: controller.signal,
    touch: () => arm(timeoutMs),
    dispose: () => {
      if (timer) clearTimeout(timer);
      timer = null;
      external?.removeEventListener("abort", onExternal);
    },
    timedOut: () => wasTimeout,
    cancelled: () => wasCancelled
  };
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return "";
    try {
      const parsed = JSON.parse(text) as {
        error?: { message?: string; code?: string | number; type?: string } | string;
        message?: string;
        code?: string | number;
      };
      const codeOf = (v: string | number | undefined): string => (v === undefined ? "" : String(v));
      if (typeof parsed.error === "string") return parsed.error;
      if (parsed.error && typeof parsed.error === "object" && parsed.error.message) {
        const code = codeOf(parsed.error.code) || codeOf(parsed.error.type);
        return code && !parsed.error.message.includes(code) ? `${parsed.error.message} (${code})` : parsed.error.message;
      }
      if (typeof parsed.message === "string") {
        const code = codeOf(parsed.code);
        return code && !parsed.message.includes(code) ? `${parsed.message} (${code})` : parsed.message;
      }
    } catch {
      /* not JSON - fall through to the raw text */
    }
    return text.slice(0, 300);
  } catch {
    return "";
  }
}

function toProviderError(status: number, detail: string): AiProviderError {
  const suffix = detail ? ` - ${detail}` : "";
  if (status === 401 || status === 403) {
    return new AiProviderError("auth", `Authentication failed (HTTP ${status}). Check the API key.${suffix}`, { status });
  }
  if (status === 404) {
    return new AiProviderError(
      "config",
      `Endpoint or model not found (HTTP 404). Check the base URL and model id.${suffix}`,
      { status }
    );
  }
  if (status === 429) {
    return new AiProviderError("rate-limit", `Rate limited by the AI provider (HTTP 429).${suffix}`, { status });
  }
  if (status >= 500) {
    return new AiProviderError("server", `AI provider error (HTTP ${status}).${suffix}`, { status });
  }
  return new AiProviderError("protocol", `Request rejected (HTTP ${status}).${suffix}`, { status });
}

/**
 * Transport used to reach the provider. The Electron main process injects
 * the `fetch` of an isolated per-provider session (configured with that
 * provider's proxy); the web build and tests use the global fetch. Injecting
 * it keeps this client free of Electron imports.
 */
export type ProviderFetch = (url: string, init?: RequestInit) => Promise<Response>;

const defaultFetch: ProviderFetch = (url, init) => fetch(url, init);

/** Runs a streaming chat completion, yielding text deltas, tool calls and a final event. */
export async function* streamChatCompletion(
  config: AiProviderConfig,
  request: AiChatRequest,
  signal?: AbortSignal,
  fetchFn: ProviderFetch = defaultFetch
): AsyncGenerator<AiStreamEvent> {
  if (!config.model?.trim()) {
    yield { type: "error", message: "No model configured for this AI provider." };
    return;
  }
  let url: string;
  try {
    url = endpoint(config);
  } catch (error) {
    yield { type: "error", message: error instanceof Error ? error.message : String(error) };
    return;
  }

  const timeout = linkedController(signal, config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: headersFor(config),
      body: JSON.stringify(buildChatRequestBody(config, request, true)),
      signal: timeout.signal
    });
  } catch (error) {
    timeout.dispose();
    yield { type: "error", message: proxyAwareError(config, error, timeout) };
    return;
  }

  if (!response.ok) {
    const detail = await readErrorBody(response);
    const headers = headersRecord(response);
    timeout.dispose();
    yield { type: "meta", status: response.status, headers };
    yield {
      type: "error",
      message: toProviderError(response.status, detail).message,
      status: response.status,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after") ?? headers["retry-after"]),
      safeToReplay: true
    };
    return;
  }

  yield { type: "meta", status: response.status, headers: headersRecord(response) };

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

  // Some gateways answer a stream request with a single JSON document.
  if (contentType.includes("application/json")) {
    try {
      const doc = (await response.json()) as WireChunk;
      if (doc.error?.message) throw new AiProviderError("server", doc.error.message);
      const choice = doc.choices?.[0];
      const message = choice?.message ?? choice?.delta ?? {};
      if (typeof message.content === "string" && message.content.length > 0) {
        yield { type: "text-delta", delta: message.content };
      }
      const calls = normalizeToolCalls(message.tool_calls ?? []);
      if (calls.length > 0) yield { type: "tool-calls", calls };
      const usage = toTokenUsage(doc.usage);
      if (usage) yield { type: "usage", usage };
      yield { type: "done", finishReason: choice?.finish_reason ?? null };
    } catch (error) {
      yield { type: "error", message: `Invalid response from AI provider: ${describeUnknown(error)}` };
    } finally {
      timeout.dispose();
    }
    return;
  }

  if (!response.body) {
    timeout.dispose();
    yield { type: "error", message: "AI provider returned an empty response body." };
    return;
  }

  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  const pending = new Map<number, { id: string; name: string; arguments: string }>();
  let finishReason: string | null = null;
  let sawAnything = false;

  const processPayload = (payload: string, out: AiStreamEvent[]): void => {
    const trimmed = payload.trim();
    if (!trimmed) return;
    if (trimmed === "[DONE]") {
      finishReason = finishReason ?? "stop";
      return;
    }
    let chunk: WireChunk;
    try {
      chunk = JSON.parse(trimmed) as WireChunk;
    } catch {
      // A provider that does not speak SSE at all sends raw JSON lines.
      return;
    }
    if (chunk.error?.message) throw new AiProviderError("server", chunk.error.message);
    const chunkUsage = toTokenUsage(chunk.usage);
    if (chunkUsage) {
      sawAnything = true;
      out.push({ type: "usage", usage: chunkUsage });
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? choice.message;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content.length > 0) {
      sawAnything = true;
      out.push({ type: "text-delta", delta: delta.content });
    }
    for (const call of delta.tool_calls ?? []) {
      sawAnything = true;
      const index = typeof call.index === "number" ? call.index : pending.size;
      const entry = pending.get(index) ?? { id: call.id ?? `call_${index}`, name: "", arguments: "" };
      if (call.id) entry.id = call.id;
      if (call.function?.name) entry.name += call.function.name;
      if (typeof call.function?.arguments === "string") entry.arguments += call.function.arguments;
      pending.set(index, entry);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      timeout.touch();
      const text = decoder.decode(value, { stream: true });
      const payloads = parser.push(text);
      const events: AiStreamEvent[] = [];
      for (const payload of payloads) processPayload(payload, events);
      for (const event of events) yield event;
    }
    const tail = decoder.decode();
    const events: AiStreamEvent[] = [];
    for (const payload of [...parser.push(tail), ...parser.flush()]) processPayload(payload, events);
    for (const event of events) yield event;

    if (pending.size > 0) {
      const calls: AiToolCall[] = [...pending.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => finalizeToolCall(entry));
      yield { type: "tool-calls", calls };
    }
    if (!sawAnything && !finishReason) {
      yield { type: "error", message: "The AI provider closed the stream without sending any content." };
      return;
    }
    yield { type: "done", finishReason };
  } catch (error) {
    if (error instanceof AiProviderError) {
      yield { type: "error", message: error.message };
    } else {
      yield { type: "error", message: proxyAwareError(config, error, timeout) };
    }
  } finally {
    timeout.dispose();
    try {
      await reader.cancel();
    } catch {
      /* the stream is already gone */
    }
  }
}

function finalizeToolCall(entry: { id: string; name: string; arguments: string }): AiToolCall {
  const raw = entry.arguments.trim();
  if (!raw) return { id: entry.id, name: entry.name, arguments: {} };
  try {
    return { id: entry.id, name: entry.name, arguments: JSON.parse(raw) };
  } catch (error) {
    return {
      id: entry.id,
      name: entry.name,
      arguments: {},
      parseError: error instanceof Error ? error.message : String(error)
    };
  }
}

function normalizeToolCalls(calls: WireToolCall[]): AiToolCall[] {
  return calls.map((call, index) => {
    const entry = {
      id: call.id ?? `call_${index}`,
      name: call.function?.name ?? "",
      arguments: call.function?.arguments ?? ""
    };
    return finalizeToolCall(entry);
  });
}

/**
 * Collects the net-error codes/messages from an error and its `cause` chain
 * (Electron/Chromium session fetch failures surface codes such as
 * ERR_PROXY_CONNECTION_FAILED either on the Error or nested under `cause`).
 * Returns upper-cased text for pattern matching; contains no credentials.
 */
function errorDetailText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current != null; depth++) {
    if (current instanceof Error) {
      parts.push(current.name, current.message);
      const withCode = current as Error & { code?: unknown; cause?: unknown };
      if (typeof withCode.code === "string") parts.push(withCode.code);
      current = withCode.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(" ").toUpperCase();
}

/**
 * When a proxy is configured, a transport failure is reported as a proxy
 * problem (with the redacted proxy URL) - the request is never silently
 * retried directly, so the user learns their proxy is down instead of
 * getting a confusing timeout against a blocked endpoint. The message is
 * scrubbed of the configured proxy password just in case an underlying
 * stack error echoed it, and API keys / auth headers are never included.
 */
function proxyAwareError(
  config: AiProviderConfig,
  error: unknown,
  timeout: { timedOut(): boolean; cancelled(): boolean }
): string {
  const base = classifyFetchError(error, timeout);
  const proxy = redactProxyUrl(config.proxyUrl);
  if (!proxy || timeout.cancelled()) return base;
  if (timeout.timedOut()) {
    return `The request timed out through the configured proxy ${proxy}. Check that the proxy is running and reachable.`;
  }
  const detail = errorDetailText(error);
  let message: string;
  if (/407|PROXY AUTHENTICATION|ERR_PROXY_AUTH|AUTHENTICATION FAILED/.test(detail)) {
    message = `The configured proxy ${proxy} rejected the request (proxy authentication failed). Check the proxy credentials saved for this provider - for SOCKS proxies note that the desktop stack only supports unauthenticated SOCKS.`;
  } else if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ERR_PROXY|PROXY CONNECTION/.test(detail)) {
    message = `Could not connect through the configured proxy ${proxy}. Check that the proxy is running and reachable at ${proxy}.`;
  } else if (/ECONNREFUSED|CONNECTION REFUSED/.test(detail)) {
    message = `Connection refused through the configured proxy ${proxy}. Is the proxy running at ${proxy}?`;
  } else {
    message = `Could not reach the AI provider through the configured proxy ${proxy}: ${base}`;
  }
  // Defence in depth: never let a credential ride along in an error string.
  try {
    const parsed = parseProxyUrl(config.proxyUrl ?? "");
    if (parsed.password) message = message.split(parsed.password).join("***");
    if (parsed.username && parsed.password) {
      message = message.split(`${parsed.username}:${parsed.password}`).join("***");
    }
  } catch {
    /* unparseable proxy URL - message already only contains the redacted form */
  }
  return message;
}

function classifyFetchError(error: unknown, timeout: { timedOut(): boolean; cancelled(): boolean }): string {
  if (timeout.cancelled()) return "Request cancelled.";
  if (timeout.timedOut()) return "The AI provider did not respond in time (request timed out).";
  if (error instanceof AiProviderError) return error.message;
  if (error instanceof Error) {
    if (error.name === "AbortError") return "Request cancelled.";
    return `Network error while contacting the AI provider: ${error.message}`;
  }
  return `Network error while contacting the AI provider: ${String(error)}`;
}

function describeUnknown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sends a tiny chat request to check that URL, key and model work.
 * Never throws; the result says what went wrong instead.
 */
export async function testProviderConnection(
  config: AiProviderConfig,
  signal?: AbortSignal,
  fetchFn: ProviderFetch = defaultFetch
): Promise<AiConnectionTestResult> {
  const started = Date.now();
  let lastHeaders: Record<string, string> | undefined;
  for await (const event of streamChatCompletion(
    { ...config, timeoutMs: Math.min(config.timeoutMs ?? DEFAULT_TIMEOUT_MS, 30_000) },
    {
      messages: [{ role: "user", content: "Reply with the single word: ready" }],
      tools: [],
      maxTokens: 24,
      temperature: 0
    },
    signal,
    fetchFn
  )) {
    if (event.type === "error") {
      return { ok: false, message: event.message, status: event.status, category: event.category, retryAfterMs: event.retryAfterMs };
    }
    if (event.type === "meta") {
      lastHeaders = event.headers;
      continue;
    }
    if (event.type === "text-delta") {
      return { ok: true, message: "Connected", latencyMs: Date.now() - started, reply: event.delta.trim(), headers: lastHeaders };
    }
    if (event.type === "done") {
      return { ok: true, message: "Connected", latencyMs: Date.now() - started, headers: lastHeaders };
    }
  }
  return { ok: false, message: "No response from the AI provider." };
}
