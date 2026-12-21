/**
 * ReliableProviderClient behaviour: bounded safe retries over the SAME
 * provider config, Retry-After honoured, billing/auth never retried,
 * partial streams never replayed, deferral for long waits, cancellation
 * during retry sleep, budgets and usage accounting. All transports are
 * scripted fakes; sleep is injected and merely records delays.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReliableProviderClient } from "../reliability/ReliableProviderClient";
import type { RawChatFn, ReliabilityEvent } from "../reliability/ReliableProviderClient";
import { RateLimitManager } from "../reliability/RateLimitManager";
import { UsageTracker } from "../reliability/UsageTracker";
import { abortError } from "../reliability/RetryManager";
import type { AiChatRequest, AiProviderConfig, AiStreamEvent, ReliabilitySettings } from "../types";
import { resolveReliabilitySettings } from "../types";

const CONFIG: AiProviderConfig = {
  id: "p1",
  name: "TokenRouter",
  baseUrl: "https://api.tokenrouter.com/v1",
  model: "deepseek/deepseek-v4.1-flash-1214-free",
  apiKey: "sk-test",
  proxyUrl: "socks5://127.0.0.1:20170"
};
const REQUEST: AiChatRequest = { messages: [{ role: "user", content: "hi" }], tools: [] };

async function collect(gen: AsyncIterable<AiStreamEvent>): Promise<AiStreamEvent[]> {
  const out: AiStreamEvent[] = [];
  for await (const event of gen) out.push(event);
  return out;
}

/** Scripted raw transport: each attempt pops the next script of events. */
function scriptedRaw(scripts: AiStreamEvent[][]): { raw: RawChatFn; calls: AiProviderConfig[] } {
  const calls: AiProviderConfig[] = [];
  let index = 0;
  const raw: RawChatFn = async function* (config) {
    calls.push({ ...config });
    const script = scripts[Math.min(index, scripts.length - 1)];
    index += 1;
    for (const event of script) yield event;
  };
  return { raw, calls };
}

interface Harness {
  client: ReliableProviderClient;
  manager: RateLimitManager;
  usage: UsageTracker;
  events: ReliabilityEvent[];
  sleeps: number[];
}

function harness(settings: Partial<ReliabilitySettings> = {}, overrides: { sleep?: Harness["client"] extends never ? never : (ms: number, s?: AbortSignal) => Promise<void> } = {}): Harness {
  const manager = new RateLimitManager({ concurrencyMode: "manual", manualMaxConcurrent: 4, globalMaxConcurrent: 8, queueTimeoutMs: 5000 });
  manager.configure(settings);
  const usage = new UsageTracker();
  const events: ReliabilityEvent[] = [];
  const sleeps: number[] = [];
  const client = new ReliableProviderClient({
    manager,
    usage,
    getSettings: () => resolveReliabilitySettings(settings),
    onEvent: e => events.push(e),
    rng: () => 0.5,
    sleep: overrides.sleep ?? (async ms => {
      sleeps.push(ms);
    })
  });
  return { client, manager, usage, events, sleeps };
}

const done: AiStreamEvent = { type: "done", finishReason: "stop" };
const text = (delta: string): AiStreamEvent => ({ type: "text-delta", delta });
const err = (status: number, message: string, extra: Partial<Extract<AiStreamEvent, { type: "error" }>> = {}): AiStreamEvent => ({
  type: "error",
  status,
  message,
  ...extra
});

let managers: RateLimitManager[] = [];
afterEach(() => {
  for (const m of managers) m.dispose();
  managers = [];
  vi.restoreAllMocks();
});

describe("safe retries", () => {
  it("retries a pre-stream 429 with the IDENTICAL config (no fallback of any kind)", async () => {
    const h = harness({ maxAttempts: 3 });
    managers.push(h.manager);
    const { raw, calls } = scriptedRaw([
      [err(429, "Rate limited (HTTP 429).", { retryAfterMs: 60, safeToReplay: true })],
      [text("hello"), done]
    ]);
    const events = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(2);
    // Byte-identical provider/model/credentials/proxy on the retry.
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[1].baseUrl).toBe(CONFIG.baseUrl);
    expect(calls[1].model).toBe(CONFIG.model);
    expect(calls[1].proxyUrl).toBe(CONFIG.proxyUrl);
    expect(calls[1].apiKey).toBe(CONFIG.apiKey);
    // Provider Retry-After honoured as the sleep.
    expect(h.sleeps).toEqual([60]);
    // Event flow: error -> retry-status -> text -> done.
    const types = events.map(e => e.type);
    expect(types).toContain("retry-status");
    expect(types[types.length - 1]).toBe("done");
    expect(h.events.some(e => e.kind === "retry-scheduled")).toBe(true);
    expect(h.events.some(e => e.kind === "recovered")).toBe(true);
    expect(h.events.some(e => e.kind === "throttled")).toBe(true);
  });

  it("retries a 503 pre-stream with backoff, bounded by maxAttempts", async () => {
    const h = harness({ maxAttempts: 3, retryBaseDelayMs: 1000, retryMaxDelayMs: 8000 });
    managers.push(h.manager);
    const { raw, calls } = scriptedRaw([[err(503, "AI provider error (HTTP 503).")]]);
    const events = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(3); // 1 initial + 2 retries = 3 total attempts
    expect(h.sleeps).toHaveLength(2);
    // attempt field increments across attempts
    const errorEvents = events.filter(e => e.type === "error");
    expect(errorEvents.map(e => (e as { attempt?: number }).attempt)).toEqual([1, 2, 3]);
    expect(h.manager.stats().accounts[0].failed).toBe(3);
  });

  it("never retries billing exhaustion disguised as 429", async () => {
    const h = harness({ maxAttempts: 3 });
    managers.push(h.manager);
    const { raw, calls } = scriptedRaw([
      [err(429, "Rate limited (HTTP 429). - Insufficient balance (insufficient_quota)")]
    ]);
    const events = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(1);
    const finalError = events[events.length - 1];
    expect(finalError).toMatchObject({ type: "error", category: "billing" });
    expect(h.events.some(e => e.kind === "billing-blocked")).toBe(true);
    expect(h.sleeps).toEqual([]);
  });

  it("never retries auth (401) or invalid payload (400)", async () => {
    const h = harness({ maxAttempts: 3 });
    managers.push(h.manager);
    const a = scriptedRaw([[err(401, "Authentication failed (HTTP 401). Check the API key.")]]);
    const eventsA = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, a.raw));
    expect(a.calls).toHaveLength(1);
    expect(eventsA[eventsA.length - 1]).toMatchObject({ type: "error", category: "auth" });
    expect(h.events.some(e => e.kind === "auth-required")).toBe(true);

    const b = scriptedRaw([[err(400, "Request rejected (HTTP 400).")]]);
    const eventsB = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, b.raw));
    expect(b.calls).toHaveLength(1);
    expect(eventsB[eventsB.length - 1]).toMatchObject({ type: "error", category: "invalid-request" });
  });

  it("honours autoRetryEnabled=false (single attempt)", async () => {
    const h = harness({ autoRetryEnabled: false, maxAttempts: 3 });
    managers.push(h.manager);
    const { raw, calls } = scriptedRaw([[err(503, "boom")], [text("ok"), done]]);
    await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(1);
  });
});

describe("streaming safety", () => {
  it("never replays after partial text streamed", async () => {
    const h = harness({ maxAttempts: 3 });
    managers.push(h.manager);
    const { raw, calls } = scriptedRaw([
      [text("partial "), err(500, "AI provider error (HTTP 500).")],
      [text("full"), done]
    ]);
    const events = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(1);
    const finalError = events[events.length - 1];
    expect(finalError).toMatchObject({ type: "error", safeToReplay: false });
    // The partial text was still delivered to the caller.
    expect(events.some(e => e.type === "text-delta")).toBe(true);
  });

  it("never replays after tool calls streamed (no duplicate execution risk)", async () => {
    const h = harness({ maxAttempts: 3 });
    managers.push(h.manager);
    const toolEvent: AiStreamEvent = {
      type: "tool-calls",
      calls: [{ id: "c1", name: "create_element", arguments: { name: "hud" } }]
    };
    const { raw, calls } = scriptedRaw([[toolEvent, err(502, "AI provider error (HTTP 502).")]]);
    const events = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(1);
    expect(events[events.length - 1]).toMatchObject({ type: "error", safeToReplay: false });
  });

  it("cancels cleanly during a retry wait", async () => {
    const h = harness(
      { maxAttempts: 3 },
      {
        sleep: async () => {
          throw abortError();
        }
      }
    );
    managers.push(h.manager);
    const { raw, calls } = scriptedRaw([[err(429, "Rate limited", { retryAfterMs: 5000 })], [text("ok"), done]]);
    const events = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(1);
    expect(events[events.length - 1]).toMatchObject({ type: "error", category: "cancelled" });
  });

  it("defers instead of sleeping through a very long provider wait", async () => {
    const h = harness({ maxAttempts: 3, deferAfterMs: 10_000 });
    managers.push(h.manager);
    const { raw, calls } = scriptedRaw([[err(429, "Rate limited", { retryAfterMs: 300_000 })]]);
    const events = await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    expect(calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    const deferred = h.events.find(e => e.kind === "retry-deferred");
    expect(deferred).toBeTruthy();
    expect(deferred!.nextRetryAt).toBeGreaterThan(Date.now());
    expect(events.some(e => e.type === "retry-status")).toBe(false);
  });
});

describe("scheduling integration", () => {
  it("runs at most the manual concurrency limit across concurrent streams", async () => {
    const h = harness({ concurrencyMode: "manual", manualMaxConcurrent: 1 });
    managers.push(h.manager);
    let releaseFirst: (() => void) | null = null;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const started: string[] = [];
    const raw: RawChatFn = async function* (config, request) {
      const tag = (request.messages[0].content as string) ?? "?";
      started.push(tag);
      if (tag === "first") await gate;
      yield text(tag);
      yield done;
    };
    const req = (content: string): AiChatRequest => ({ messages: [{ role: "user", content }], tools: [] });
    const p1 = collect(h.client.streamChatCompletion(CONFIG, req("first"), raw));
    const p2 = collect(h.client.streamChatCompletion(CONFIG, req("second"), raw));
    // Give both a chance to start; only the first may be inside raw().
    await new Promise(r => setTimeout(r, 40));
    expect(started).toEqual(["first"]);
    releaseFirst!();
    await Promise.all([p1, p2]);
    expect(started).toEqual(["first", "second"]);
  });

  it("passes meta headers to the scheduler (observed in stats)", async () => {
    const h = harness({});
    managers.push(h.manager);
    const { raw } = scriptedRaw([
      [
        { type: "meta", status: 200, headers: { "x-ratelimit-limit-requests": "60", "x-ratelimit-remaining-requests": "41" } },
        text("ok"),
        done
      ]
    ]);
    await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    const account = h.manager.stats().accounts[0];
    expect(account.headers?.limitRequests).toBe(60);
    expect(account.headers?.remainingRequests).toBe(41);
  });
});

describe("budgets + usage", () => {
  it("blocks before any network call when the task budget is exhausted", async () => {
    const h = harness({ taskTokenBudget: 100 });
    managers.push(h.manager);
    h.usage.record({
      providerId: "p1",
      providerLabel: "TokenRouter",
      model: CONFIG.model,
      confirmed: true,
      promptTokens: 90,
      completionTokens: 20,
      totalTokens: 110,
      retryOverhead: false,
      at: Date.now(),
      taskId: "task-1"
    });
    const { raw, calls } = scriptedRaw([[text("ok"), done]]);
    const events = await collect(
      h.client.streamChatCompletion(CONFIG, REQUEST, raw, { context: { priority: 1, taskId: "task-1" } })
    );
    expect(calls).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error" });
    expect((events[0] as { message: string }).message).toContain("Task token budget");
    expect(h.events.some(e => e.kind === "budget-blocked")).toBe(true);
  });

  it("records provider-confirmed usage separately from estimates", async () => {
    const h = harness({});
    managers.push(h.manager);
    const { raw } = scriptedRaw([
      [text("ok"), { type: "usage", usage: { promptTokens: 42, completionTokens: 7, totalTokens: 49 } }, done]
    ]);
    await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    const daily = h.usage.dailySummary();
    expect(daily.confirmedTokens).toBe(49);
    expect(daily.estimatedTokens).toBe(0);

    const second = scriptedRaw([[text("no usage here"), done]]);
    await collect(h.client.streamChatCompletion(CONFIG, REQUEST, second.raw));
    const daily2 = h.usage.dailySummary();
    expect(daily2.confirmedTokens).toBe(49);
    expect(daily2.estimatedTokens).toBeGreaterThan(0);
  });

  it("marks retry attempts as retry overhead in usage records", async () => {
    const h = harness({ maxAttempts: 2 });
    managers.push(h.manager);
    const { raw } = scriptedRaw([
      [err(503, "boom")],
      [text("ok"), { type: "usage", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } }, done]
    ]);
    await collect(h.client.streamChatCompletion(CONFIG, REQUEST, raw));
    const daily = h.usage.dailySummary();
    expect(daily.retryOverheadTokens).toBe(15);
  });
});
