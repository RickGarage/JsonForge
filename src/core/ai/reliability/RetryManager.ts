/**
 * Intelligent retry policy for AI provider requests.
 *
 * Pure, deterministic logic (clock/RNG injectable for tests) used by the
 * reliable streaming client:
 * - classifies HTTP/provider failures into categories with distinct
 *   behaviour (temporary throttling vs billing exhaustion vs auth vs
 *   invalid payload vs server/network faults);
 * - honours `Retry-After` (seconds or HTTP-date) and common
 *   `X-RateLimit-*` headers when present;
 * - exponential backoff with jitter, bounded attempts/duration, and a
 *   "defer" threshold: unusually long provider delays are NOT slept
 *   through automatically - the request is deferred with its expected
 *   retry time so the user can retry manually.
 *
 * Crucially, retries here NEVER change provider, model, credentials or
 * proxy: the retry layer re-issues the byte-identical request through
 * the same configured transport. There is deliberately no provider
 * fallback anywhere in JsonForge.
 */
import type { ProviderErrorCategory, ReliabilitySettings } from "../types";

// ------------------------------------------------------------------ headers

export interface RateLimitHeaders {
  retryAfterMs?: number;
  /** Requests limit (e.g. x-ratelimit-limit-requests or x-ratelimit-limit). */
  limitRequests?: number;
  remainingRequests?: number;
  /** Token limit when the provider exposes the token dimension separately. */
  limitTokens?: number;
  remainingTokens?: number;
  /** Milliseconds until the relevant window resets. */
  resetMs?: number;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return undefined;
}

/** Parses a Retry-After value (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(value: string | undefined | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-")) return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }
  // HTTP-date branch: must look date-like (month name / GMT / dashes+time),
  // otherwise odd numeric strings ("-5", "2026") would parse as years.
  if (!/[A-Za-z]{3}/.test(trimmed) && !/\d{4}-\d{2}/.test(trimmed)) return undefined;
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - now);
  return undefined;
}

/** Parses "1m30s" / "45s" / "2m" style reset durations into milliseconds. */
function parseDurationMs(value: string): number | undefined {
  const match = /^(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s?)?$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  const minutes = match[1] ? Number(match[1]) : 0;
  const seconds = match[2] ? Number(match[2]) : 0;
  return Math.round((minutes * 60 + seconds) * 1000);
}

function parseResetMs(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (num > 1e12) return Math.max(0, num - now); // epoch ms
    if (num > 1e9) return Math.max(0, num * 1000 - now); // epoch s
    return num * 1000; // seconds-until-reset
  }
  const duration = parseDurationMs(trimmed);
  if (duration !== undefined) return duration;
  const dateMs = Date.parse(trimmed);
  return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - now);
}

function parseCount(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const num = Number(value.trim());
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

/**
 * Extracts rate-limit metadata from response headers (any casing).
 * Supports the de-facto standard names plus OpenAI-style suffixed variants.
 * Absent headers yield undefined fields - we never invent limits.
 */
export function parseRateLimitHeaders(
  headers: Record<string, string> | undefined | null,
  now = Date.now()
): RateLimitHeaders {
  if (!headers) return {};
  const limitRequests =
    parseCount(headerValue(headers, "x-ratelimit-limit-requests")) ??
    parseCount(headerValue(headers, "x-ratelimit-limit"));
  const remainingRequests =
    parseCount(headerValue(headers, "x-ratelimit-remaining-requests")) ??
    parseCount(headerValue(headers, "x-ratelimit-remaining"));
  const limitTokens = parseCount(headerValue(headers, "x-ratelimit-limit-tokens"));
  const remainingTokens = parseCount(headerValue(headers, "x-ratelimit-remaining-tokens"));
  const reset =
    parseResetMs(headerValue(headers, "x-ratelimit-reset-requests"), now) ??
    parseResetMs(headerValue(headers, "x-ratelimit-reset-tokens"), now) ??
    parseResetMs(headerValue(headers, "x-ratelimit-reset"), now);
  const retryAfterMs = parseRetryAfterMs(headerValue(headers, "retry-after"), now);
  const out: RateLimitHeaders = {};
  if (retryAfterMs !== undefined) out.retryAfterMs = retryAfterMs;
  if (limitRequests !== undefined) out.limitRequests = limitRequests;
  if (remainingRequests !== undefined) out.remainingRequests = remainingRequests;
  if (limitTokens !== undefined) out.limitTokens = limitTokens;
  if (remainingTokens !== undefined) out.remainingTokens = remainingTokens;
  if (reset !== undefined) out.resetMs = reset;
  return out;
}

// ------------------------------------------------------------ classification

export interface ProviderErrorInfo {
  category: ProviderErrorCategory;
  /** Whether an automatic retry is ever appropriate for this failure. */
  retryable: boolean;
  /** What the app should do / tell the user. */
  action: "retry" | "fix-credentials" | "check-model-or-permissions" | "top-up-or-billing" | "fix-request" | "none";
  /** Human-readable, credential-free summary. */
  summary: string;
}

const BILLING_PATTERNS = [
  /insufficient[_ ]quota/i,
  /budget[_ ]exceeded/i,
  /insufficient[_ ]balance/i,
  /insufficient[_ ]credit/i,
  /credit[_ ]exhausted/i,
  /billing/i,
  /payment[_ ]required/i,
  /balance/i,
  /exceeded your current quota/i,
  /monthly[_ ]quota[_ ]exceeded/i,
  /quota[_ ]exceeded/i
];

const THROTTLE_PATTERNS = [/rate[_ ]limit/i, /too many requests/i, /slow down/i, /temporarily rate/i, /overloaded/i];

function bodyCode(body: string): string {
  // OpenAI-style: {"error":{"code":"..."}} or {"code":"..."} - regex is fine here.
  const match = /"code"\s*:\s*"([^"]+)"/.exec(body) ?? /"type"\s*:\s*"([^"]+)"/.exec(body);
  return match?.[1]?.toLowerCase() ?? "";
}

export interface ClassifyInput {
  status?: number;
  /** Provider error message (already stripped of anything secret by callers). */
  message: string;
  /** Raw error body when available (searched for codes; never echoed back). */
  body?: string;
  headers?: Record<string, string>;
  /** Transport-level failure hint (timeout/reset/DNS) when there is no HTTP status. */
  networkError?: boolean;
  cancelled?: boolean;
}

/**
 * Classifies a provider failure. The subtle case is HTTP 429: it covers
 * BOTH temporary throttling (retry after cooldown) and billing/quota
 * exhaustion (stop and tell the user to top up / fix billing). The body
 * code/message disambiguates; when in doubt a 429 is treated as throttling
 * but bounded attempts + defer threshold keep it safe.
 */
export function classifyProviderError(input: ClassifyInput): ProviderErrorInfo {
  const { status } = input;
  const message = input.message ?? "";
  const haystack = `${message} ${input.body ?? ""}`;
  const code = bodyCode(input.body ?? "");

  if (input.cancelled) {
    return { category: "cancelled", retryable: false, action: "none", summary: "Request cancelled." };
  }

  const billingHit = BILLING_PATTERNS.some(p => p.test(haystack) || p.test(code));
  const looksLikeBilling =
    status === 402 ||
    (billingHit && (status === 402 || status === 429 || status === 403)) ||
    /insufficient(?![a-z_]*\s*context)/i.test(code);

  if (looksLikeBilling) {
    return {
      category: "billing",
      retryable: false,
      action: "top-up-or-billing",
      summary: "The provider reports a billing restriction (insufficient balance/credits or quota exhausted). Retrying will not help - top up or check the account billing settings."
    };
  }

  if (status === 401) {
    return {
      category: "auth",
      retryable: false,
      action: "fix-credentials",
      summary: "Authentication failed (HTTP 401). The API key was rejected - update it in AI settings."
    };
  }
  if (status === 403) {
    return {
      category: "permission",
      retryable: false,
      action: "check-model-or-permissions",
      summary: "The provider forbade the request (HTTP 403). The key may lack permission for this model - check the model ID and plan limits in AI settings."
    };
  }
  if (status === 404) {
    return {
      category: "not-found",
      retryable: false,
      action: "check-model-or-permissions",
      summary: "The provider could not find the endpoint or model (HTTP 404). Check the base URL and model ID in AI settings."
    };
  }
  if (status === 429) {
    return {
      category: "throttled",
      retryable: true,
      action: "retry",
      summary: THROTTLE_PATTERNS.some(p => p.test(haystack)) || code.includes("rate")
        ? "Rate limited by the provider (HTTP 429). Waiting for the cooldown, then retrying the same provider and model."
        : "Rate limited by the provider (HTTP 429). Waiting, then retrying the same provider and model."
    };
  }
  if (status === 400 || status === 422) {
    return {
      category: "invalid-request",
      retryable: false,
      action: "fix-request",
      summary: `The provider rejected the request payload (HTTP ${status}). This is usually a model/configuration problem, not a transient failure.`
    };
  }
  if (status === 408 || status === 425 || (status !== undefined && status >= 500 && status < 600)) {
    return {
      category: "server",
      retryable: true,
      action: "retry",
      summary: `Provider reported a temporary server problem (HTTP ${status}). Retrying the same provider and model.`
    };
  }
  if (status === undefined) {
    if (input.networkError || /timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed|network/i.test(message)) {
      return {
        category: "network",
        retryable: true,
        action: "retry",
        summary: "Network failure reaching the provider. Retrying the same provider, model and proxy."
      };
    }
    return {
      category: "protocol",
      retryable: false,
      action: "none",
      summary: "Unexpected provider error. See diagnostics for details."
    };
  }
  return {
    category: "invalid-request",
    retryable: false,
    action: "fix-request",
    summary: `Request rejected (HTTP ${status}).`
  };
}

// ------------------------------------------------------------------- delays

export interface RetryDelayDecision {
  delayMs: number;
  /** True when the required wait exceeds the auto-retry defer threshold. */
  deferred: boolean;
  /** Provider-instructed delay (Retry-After) when present. */
  providerDelayMs?: number;
}

/**
 * Computes the wait before the next attempt.
 * - A provider Retry-After always wins over local backoff (never retry
 *   earlier than the provider asked), unless it exceeds the defer
 *   threshold, in which case deferred=true and the caller stops with a
 *   "retry manually later" state instead of sleeping indefinitely.
 * - Otherwise exponential backoff with equal jitter, capped.
 */
export function computeRetryDelay(options: {
  attempt: number; // the attempt that just failed (1-based)
  settings: ReliabilitySettings;
  retryAfterMs?: number;
  rng?: () => number;
}): RetryDelayDecision {
  const { attempt, settings } = options;
  const rng = options.rng ?? Math.random;
  if (options.retryAfterMs !== undefined) {
    const providerDelayMs = Math.max(0, options.retryAfterMs);
    if (providerDelayMs > settings.deferAfterMs) {
      return { delayMs: providerDelayMs, deferred: true, providerDelayMs };
    }
    return { delayMs: providerDelayMs, deferred: false, providerDelayMs };
  }
  const exponential = settings.retryBaseDelayMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(exponential, settings.retryMaxDelayMs);
  // Equal jitter: half fixed, half uniform - avoids both thundering-herd
  // synchronisation (pure exponential) and useless near-zero waits (full jitter).
  const delayMs = Math.round(capped / 2 + rng() * (capped / 2));
  return { delayMs, deferred: delayMs > settings.deferAfterMs, providerDelayMs: undefined };
}

/** Abortable sleep used between retry attempts. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
