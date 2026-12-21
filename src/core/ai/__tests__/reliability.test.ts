/**
 * RetryManager policy tests: header parsing, error classification and
 * delay computation. Pure and deterministic (injected clock/RNG).
 */
import { describe, expect, it } from "vitest";
import {
  classifyProviderError,
  computeRetryDelay,
  parseRateLimitHeaders,
  parseRetryAfterMs
} from "../reliability/RetryManager";
import { resolveReliabilitySettings } from "../types";

const NOW = Date.parse("2026-12-21T12:00:00Z");

describe("parseRetryAfterMs", () => {
  it("parses delta-seconds", () => {
    expect(parseRetryAfterMs("2", NOW)).toBe(2000);
    expect(parseRetryAfterMs("0", NOW)).toBe(0);
    expect(parseRetryAfterMs("1.5", NOW)).toBe(1500);
  });

  it("parses HTTP-date", () => {
    expect(parseRetryAfterMs("Sun, 21 Dec 2026 12:00:10 GMT", NOW)).toBe(10_000);
    // Past dates clamp to 0, never negative.
    expect(parseRetryAfterMs("Sun, 21 Dec 2026 11:59:00 GMT", NOW)).toBe(0);
  });

  it("rejects garbage", () => {
    expect(parseRetryAfterMs(undefined, NOW)).toBeUndefined();
    expect(parseRetryAfterMs("", NOW)).toBeUndefined();
    expect(parseRetryAfterMs("soon-ish", NOW)).toBeUndefined();
    expect(parseRetryAfterMs("-5", NOW)).toBeUndefined();
  });
});

describe("parseRateLimitHeaders", () => {
  it("reads the common header family case-insensitively", () => {
    const parsed = parseRateLimitHeaders(
      {
        "X-RateLimit-Limit-Requests": "60",
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-reset-requests": "45s",
        "Retry-After": "3"
      },
      NOW
    );
    expect(parsed.limitRequests).toBe(60);
    expect(parsed.remainingRequests).toBe(0);
    expect(parsed.resetMs).toBe(45_000);
    expect(parsed.retryAfterMs).toBe(3000);
  });

  it("reads token-dimension headers separately", () => {
    const parsed = parseRateLimitHeaders(
      {
        "x-ratelimit-limit-tokens": "1000000",
        "x-ratelimit-remaining-tokens": "999000",
        "x-ratelimit-reset-tokens": "2m"
      },
      NOW
    );
    expect(parsed.limitTokens).toBe(1_000_000);
    expect(parsed.remainingTokens).toBe(999_000);
    expect(parsed.resetMs).toBe(120_000);
  });

  it("reads bare limit/remaining/reset variants", () => {
    const parsed = parseRateLimitHeaders(
      { "x-ratelimit-limit": "10", "x-ratelimit-remaining": "9", "x-ratelimit-reset": "30" },
      NOW
    );
    expect(parsed.limitRequests).toBe(10);
    expect(parsed.remainingRequests).toBe(9);
    expect(parsed.resetMs).toBe(30_000);
  });

  it("returns empty object when nothing is present (never invents limits)", () => {
    expect(parseRateLimitHeaders({ "content-type": "application/json" }, NOW)).toEqual({});
    expect(parseRateLimitHeaders(undefined, NOW)).toEqual({});
    expect(parseRateLimitHeaders(null, NOW)).toEqual({});
  });
});

describe("classifyProviderError", () => {
  it("classifies a plain 429 as throttling (retryable)", () => {
    const info = classifyProviderError({ status: 429, message: "Rate limited by the AI provider (HTTP 429)." });
    expect(info.category).toBe("throttled");
    expect(info.retryable).toBe(true);
  });

  it("distinguishes billing exhaustion hidden inside a 429", () => {
    const info = classifyProviderError({
      status: 429,
      message: "Rate limited by the AI provider (HTTP 429). - insufficient quota (insufficient_quota)"
    });
    expect(info.category).toBe("billing");
    expect(info.retryable).toBe(false);
    expect(info.action).toBe("top-up-or-billing");
  });

  it("classifies 402 and billing codes as billing even on 403", () => {
    expect(classifyProviderError({ status: 402, message: "Payment required" }).category).toBe("billing");
    expect(
      classifyProviderError({ status: 403, message: "budget_exceeded for this key" }).category
    ).toBe("billing");
  });

  it("maps auth/permission/not-found deterministically", () => {
    expect(classifyProviderError({ status: 401, message: "bad key" }).category).toBe("auth");
    expect(classifyProviderError({ status: 401, message: "bad key" }).retryable).toBe(false);
    expect(classifyProviderError({ status: 403, message: "forbidden" }).category).toBe("permission");
    expect(classifyProviderError({ status: 404, message: "no such model" }).category).toBe("not-found");
  });

  it("does not blindly retry 400/422", () => {
    for (const status of [400, 422]) {
      const info = classifyProviderError({ status, message: "invalid payload" });
      expect(info.category).toBe("invalid-request");
      expect(info.retryable).toBe(false);
    }
  });

  it("treats 408/425/5xx as bounded-retry server errors", () => {
    for (const status of [408, 425, 500, 502, 503, 504]) {
      const info = classifyProviderError({ status, message: "boom" });
      expect(info.category).toBe("server");
      expect(info.retryable).toBe(true);
    }
  });

  it("treats transport failures as retryable network errors", () => {
    const info = classifyProviderError({ message: "fetch failed: ECONNRESET", networkError: true });
    expect(info.category).toBe("network");
    expect(info.retryable).toBe(true);
  });

  it("honours explicit cancellation", () => {
    const info = classifyProviderError({ message: "anything", cancelled: true });
    expect(info.category).toBe("cancelled");
    expect(info.retryable).toBe(false);
  });
});

describe("computeRetryDelay", () => {
  const settings = resolveReliabilitySettings({ retryBaseDelayMs: 1000, retryMaxDelayMs: 8000, deferAfterMs: 60_000 });

  it("provider Retry-After always wins over local backoff", () => {
    const decision = computeRetryDelay({ attempt: 3, settings, retryAfterMs: 2500, rng: () => 0.5 });
    expect(decision.delayMs).toBe(2500);
    expect(decision.providerDelayMs).toBe(2500);
    expect(decision.deferred).toBe(false);
  });

  it("defers provider waits beyond the threshold instead of sleeping", () => {
    const decision = computeRetryDelay({ attempt: 1, settings, retryAfterMs: 120_000 });
    expect(decision.deferred).toBe(true);
    expect(decision.delayMs).toBe(120_000);
  });

  it("uses capped exponential backoff with equal jitter", () => {
    // rng=0 -> lower half (cap/2); rng=1 -> full cap.
    expect(computeRetryDelay({ attempt: 1, settings, rng: () => 0 }).delayMs).toBe(500);
    expect(computeRetryDelay({ attempt: 1, settings, rng: () => 1 }).delayMs).toBe(1000);
    expect(computeRetryDelay({ attempt: 2, settings, rng: () => 1 }).delayMs).toBe(2000);
    // Cap: attempt 10 would be 512s uncapped -> capped at 8000.
    expect(computeRetryDelay({ attempt: 10, settings, rng: () => 1 }).delayMs).toBe(8000);
    expect(computeRetryDelay({ attempt: 10, settings, rng: () => 0 }).delayMs).toBe(4000);
  });

  it("delay is monotonically bounded by the configured cap", () => {
    for (let attempt = 1; attempt <= 8; attempt++) {
      for (const r of [0, 0.25, 0.5, 0.75, 1]) {
        const delay = computeRetryDelay({ attempt, settings, rng: () => r }).delayMs;
        expect(delay).toBeGreaterThan(0);
        expect(delay).toBeLessThanOrEqual(8000);
      }
    }
  });
});
