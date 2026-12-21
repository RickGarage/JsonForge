/**
 * RateLimitManager scheduling tests: per-account budgets (shared by
 * duplicated provider configs), priorities, adaptive concurrency,
 * cooldowns, queue timeouts and cancellation. Deterministic with short
 * real timers and generous watchdog races so failures never hang.
 */
import { afterEach, describe, expect, it } from "vitest";
import { QueueTimeoutError, RateLimitManager, accountKeyOf } from "../reliability/RateLimitManager";
import { credentialFingerprint } from "../types";

const tick = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function withWatchdog<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    promise,
    tick(ms).then(() => {
      throw new Error("watchdog: promise did not settle in time");
    })
  ]);
}

let manager: RateLimitManager | null = null;
afterEach(() => {
  manager?.dispose();
  manager = null;
});

function makeManager(settings?: ConstructorParameters<typeof RateLimitManager>[0]): RateLimitManager {
  manager = new RateLimitManager({
    concurrencyMode: "manual",
    manualMaxConcurrent: 2,
    autoMaxConcurrent: 4,
    globalMaxConcurrent: 8,
    queueTimeoutMs: 5000,
    ...settings
  });
  return manager;
}

describe("account grouping", () => {
  it("duplicated configs for the same account share one budget key", () => {
    const fp = credentialFingerprint("https://api.tokenrouter.com/v1", "sk-shared");
    const a = accountKeyOf({ providerId: "p1", label: "TokenRouter A", baseUrl: "https://api.tokenrouter.com/v1", credentialFingerprint: fp });
    const b = accountKeyOf({ providerId: "p2", label: "TokenRouter B", baseUrl: "https://api.tokenrouter.com/v1", credentialFingerprint: fp });
    expect(a).toBe(b);
    expect(a).not.toContain("sk-shared");
  });

  it("different credentials get different budgets", () => {
    const a = accountKeyOf({ providerId: "p1", label: "A", baseUrl: "https://x.test/v1", credentialFingerprint: credentialFingerprint("https://x.test/v1", "k1") });
    const b = accountKeyOf({ providerId: "p2", label: "B", baseUrl: "https://x.test/v1", credentialFingerprint: credentialFingerprint("https://x.test/v1", "k2") });
    expect(a).not.toBe(b);
  });
});

describe("manual concurrency + shared account", () => {
  it("enforces one budget across two provider entries of the same account", async () => {
    const m = makeManager({ manualMaxConcurrent: 1 });
    const key = accountKeyOf({ providerId: "p1", label: "Shared", baseUrl: "https://x.test/v1", credentialFingerprint: "fp1" });
    const first = await m.acquire({ accountKey: key, label: "Shared", priority: 1 });
    let secondStarted = false;
    const secondPromise = m.acquire({ accountKey: key, label: "Shared (dup)", priority: 1 }).then(lease => {
      secondStarted = true;
      return lease;
    });
    await tick(40);
    expect(secondStarted).toBe(false);
    const stats = m.stats();
    expect(stats.accounts).toHaveLength(1);
    expect(stats.accounts[0].active).toBe(1);
    expect(stats.accounts[0].queued).toBe(1);
    first.release({ kind: "success" });
    const second = await withWatchdog(secondPromise);
    expect(secondStarted).toBe(true);
    second.release({ kind: "success" });
  });

  it("respects the global cap across accounts", async () => {
    const m = makeManager({ manualMaxConcurrent: 4, globalMaxConcurrent: 1 });
    const l1 = await m.acquire({ accountKey: "acct:a", label: "A", priority: 1 });
    let started = false;
    const p2 = m.acquire({ accountKey: "acct:b", label: "B", priority: 1 }).then(l => {
      started = true;
      return l;
    });
    await tick(40);
    expect(started).toBe(false);
    l1.release({ kind: "success" });
    const l2 = await withWatchdog(p2);
    l2.release({ kind: "success" });
  });
});

describe("priorities", () => {
  it("starts higher-priority queued work first regardless of arrival order", async () => {
    const m = makeManager({ manualMaxConcurrent: 1 });
    const holder = await m.acquire({ accountKey: "acct:a", label: "A", priority: 3 });
    const order: string[] = [];
    const low = m.acquire({ accountKey: "acct:a", label: "A", priority: 5 }).then(l => {
      order.push("background");
      return l;
    });
    const high = m.acquire({ accountKey: "acct:a", label: "A", priority: 1 }).then(l => {
      order.push("agent");
      return l;
    });
    const mid = m.acquire({ accountKey: "acct:a", label: "A", priority: 3 }).then(l => {
      order.push("retry");
      return l;
    });
    holder.release({ kind: "success" });
    const lHigh = await withWatchdog(high);
    lHigh.release({ kind: "success" });
    const lMid = await withWatchdog(mid);
    lMid.release({ kind: "success" });
    const lLow = await withWatchdog(low);
    lLow.release({ kind: "success" });
    expect(order).toEqual(["agent", "retry", "background"]);
  });
});

describe("queue timeout + cancellation", () => {
  it("rejects with QueueTimeoutError after the configured wait", async () => {
    const m = makeManager({ manualMaxConcurrent: 1, queueTimeoutMs: 60 });
    const holder = await m.acquire({ accountKey: "acct:a", label: "A", priority: 1 });
    await expect(m.acquire({ accountKey: "acct:a", label: "A", priority: 1 })).rejects.toBeInstanceOf(QueueTimeoutError);
    holder.release({ kind: "success" });
    expect(m.stats().accounts[0].queued).toBe(0);
  });

  it("removes aborted waiters immediately", async () => {
    const m = makeManager({ manualMaxConcurrent: 1 });
    const holder = await m.acquire({ accountKey: "acct:a", label: "A", priority: 1 });
    const controller = new AbortController();
    const waiting = m.acquire({ accountKey: "acct:a", label: "A", priority: 1, signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(m.stats().accounts[0].queued).toBe(0);
    holder.release({ kind: "success" });
  });
});

describe("adaptive concurrency (auto mode)", () => {
  it("starts conservative, grows with sustained success, shrinks on throttling", async () => {
    const m = makeManager({ concurrencyMode: "auto", autoMaxConcurrent: 4 });
    const key = "acct:auto";
    const limit = () => m.stats().accounts.find(a => a.accountKey === key)?.limit;
    // First lease: limit starts at 1.
    const l1 = await m.acquire({ accountKey: key, label: "Auto", priority: 1 });
    expect(limit()).toBe(1);
    l1.release({ kind: "success" });

    // Many successes grow the limit toward the ceiling.
    for (let i = 0; i < 40; i++) {
      const lease = await m.acquire({ accountKey: key, label: "Auto", priority: 1 });
      lease.release({ kind: "success" });
    }
    expect(limit()).toBe(4);

    // A throttle halves it (multiplicative decrease).
    const l2 = await m.acquire({ accountKey: key, label: "Auto", priority: 1 });
    l2.release({ kind: "throttled", retryAfterMs: 1 });
    expect(limit()).toBe(2);
    await tick(10);
  });

  it("cooldown blocks new starts until the provider wait expires, then resumes", async () => {
    const m = makeManager({ concurrencyMode: "manual", manualMaxConcurrent: 2 });
    const key = "acct:cool";
    const l1 = await m.acquire({ accountKey: key, label: "Cool", priority: 1 });
    l1.release({ kind: "throttled", retryAfterMs: 90 });
    let started = false;
    const pending = m.acquire({ accountKey: key, label: "Cool", priority: 1 }).then(l => {
      started = true;
      return l;
    });
    await tick(30);
    expect(started).toBe(false);
    expect(m.stats().accounts[0].status).toBe("throttled");
    const l2 = await withWatchdog(pending, 1000);
    expect(started).toBe(true);
    l2.release({ kind: "success" });
  });

  it("honours X-RateLimit remaining=0 with a reset window as a cooldown", async () => {
    const m = makeManager({ manualMaxConcurrent: 2 });
    const lease = await m.acquire({ accountKey: "acct:h", label: "H", priority: 1 });
    m.observeHeaders("acct:h", {
      "x-ratelimit-limit-requests": "60",
      "x-ratelimit-remaining-requests": "0",
      "x-ratelimit-reset-requests": "5s"
    });
    lease.release({ kind: "success" });
    const stats = m.stats().accounts[0];
    expect(stats.status).toBe("throttled");
    expect(stats.headers?.remainingRequests).toBe(0);
    expect(stats.headers?.limitRequests).toBe(60);
  });
});

describe("stats + clearStats", () => {
  it("tracks outcomes/latency and resets counters + AIMD on clear", async () => {
    const m = makeManager({ concurrencyMode: "auto", autoMaxConcurrent: 4 });
    const key = "acct:s";
    for (let i = 0; i < 6; i++) {
      const lease = await m.acquire({ accountKey: key, label: "S", priority: 1 });
      lease.release({ kind: "success" });
    }
    const lease = await m.acquire({ accountKey: key, label: "S", priority: 1 });
    lease.release({ kind: "error", category: "server", status: 503 });
    m.noteRetry(key);
    const before = m.stats().accounts[0];
    expect(before.completedOk).toBe(6);
    expect(before.failed).toBe(1);
    expect(before.retryCount).toBe(1);
    expect(before.lastError).toMatchObject({ category: "server", status: 503 });

    m.clearStats();
    const after = m.stats().accounts[0];
    expect(after.completedOk).toBe(0);
    expect(after.failed).toBe(0);
    expect(after.retryCount).toBe(0);
    expect(after.limit).toBe(1); // back to conservative start
    expect(after.lastError).toBeNull();
  });
});
