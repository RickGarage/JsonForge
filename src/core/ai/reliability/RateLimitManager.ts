/**
 * Central request scheduler for every AI provider interaction.
 *
 * All chat streams, tool-call rounds and connection tests - from every
 * conversation and agent session, in whichever process owns the transport
 * (renderer web build, Electron main process) - acquire a lease here
 * before touching the network. This is the ONLY place concurrency is
 * decided; provider clients and UI components never implement their own
 * limiting.
 *
 * Model:
 * - Accounts: requests are grouped by account key (provider credential
 *   fingerprint + base URL when available, else provider id), so duplicated
 *   provider entries for the same account SHARE one budget instead of each
 *   getting their own allowance. Keys never contain secrets.
 * - Per-account queue ordered by priority (agent task > tool-result
 *   continuation > user retry > connection test > background), FIFO within
 *   a priority. A global in-flight cap sits above all accounts.
 * - Adaptive concurrency (Auto mode): AIMD - additive increase on
 *   sustained success, multiplicative decrease on throttling, floored at 1
 *   and ceiled at the configured maximum; Manual mode pins a fixed limit.
 *   Nothing about any provider's published thresholds is hardcoded - the
 *   manager learns from observed successes, 429s, Retry-After and
 *   X-RateLimit-* headers.
 * - Cooldowns: a throttled account pauses new starts until the provider's
 *   Retry-After (or a bounded local backoff) expires; queued requests wait
 *   (or time out with a clear error), they never execute early.
 * - Cancellation: an aborted signal removes the waiter immediately.
 *
 * The manager performs NO retries and NO provider changes itself - it only
 * schedules. Retry policy lives in RetryManager/ReliableProviderClient,
 * which re-issue the identical request through the same transport.
 */
import type { ReliabilitySettings, RequestPriority } from "../types";
import { resolveReliabilitySettings } from "../types";
import { abortError, parseRateLimitHeaders } from "./RetryManager";
import type { RateLimitHeaders } from "./RetryManager";

export interface AccountKeyInput {
  providerId: string;
  /** Display label (provider name from settings - never a credential). */
  label: string;
  baseUrl?: string;
  /** Non-secret grouping fingerprint (see credentialFingerprint). */
  credentialFingerprint?: string;
}

/** Stable account grouping key for a provider config. */
export function accountKeyOf(input: AccountKeyInput): string {
  if (input.credentialFingerprint) return `acct:${input.credentialFingerprint}`;
  return `provider:${input.providerId}@${(input.baseUrl ?? "").trim()}`;
}

export interface AccountStats {
  accountKey: string;
  label: string;
  status: "healthy" | "throttled" | "unavailable" | "idle";
  active: number;
  queued: number;
  /** Current effective concurrency limit (may be fractional internally). */
  limit: number;
  concurrencyMode: "auto" | "manual";
  cooldownUntil: number | null;
  completedOk: number;
  failed: number;
  throttledCount: number;
  retryCount: number;
  avgLatencyMs: number;
  lastLatencyMs: number | null;
  lastError: { category: string; status?: number; at: number } | null;
  lastSuccessAt: number | null;
  headers?: {
    limitRequests?: number;
    remainingRequests?: number;
    limitTokens?: number;
    remainingTokens?: number;
    resetMs?: number;
  };
}

export interface ReliabilitySnapshot {
  accounts: AccountStats[];
  globalActive: number;
  globalMaxConcurrent: number;
  concurrencyMode: "auto" | "manual";
  generatedAt: number;
}

export type LeaseOutcome =
  | { kind: "success" }
  | { kind: "throttled"; retryAfterMs?: number }
  | { kind: "error"; category?: string; status?: number }
  | { kind: "aborted" };

export interface Lease {
  release(outcome: LeaseOutcome): void;
  readonly accountKey: string;
}

interface Waiter {
  priority: RequestPriority;
  seq: number;
  resolve: (lease: Lease) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timeout?: ReturnType<typeof setTimeout>;
  enqueuedAt: number;
}

interface Account {
  key: string;
  label: string;
  queue: Waiter[];
  active: number;
  /** AIMD float limit (auto mode). */
  limitFloat: number;
  cooldownUntil: number;
  throttleStreak: number;
  completedOk: number;
  failed: number;
  throttledCount: number;
  retryCount: number;
  totalLatencyMs: number;
  lastLatencyMs: number | null;
  lastError: AccountStats["lastError"];
  lastSuccessAt: number | null;
  headers?: AccountStats["headers"];
  pumpTimer?: ReturnType<typeof setTimeout>;
}

export class QueueTimeoutError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "QueueTimeoutError";
  }
}

const INITIAL_AUTO_LIMIT = 1;

export class RateLimitManager {
  private settings: ReliabilitySettings;
  private readonly accounts = new Map<string, Account>();
  private globalActive = 0;
  private seq = 0;
  private disposed = false;

  public constructor(settings?: Partial<ReliabilitySettings>) {
    this.settings = resolveReliabilitySettings(settings);
  }

  /** Applies fresh settings (called by owners whenever they change). */
  public configure(partial: Partial<ReliabilitySettings>): void {
    this.settings = resolveReliabilitySettings({ ...this.settings, ...partial });
    this.pumpAll();
  }

  public getSettings(): ReliabilitySettings {
    return { ...this.settings };
  }

  /**
   * Waits for a concurrency slot for this account at the given priority.
   * Resolves with a lease that MUST be released exactly once; rejects with
   * AbortError on cancellation or QueueTimeoutError after queueTimeoutMs.
   */
  public acquire(request: {
    accountKey: string;
    label: string;
    priority: RequestPriority;
    signal?: AbortSignal;
  }): Promise<Lease> {
    if (this.disposed) return Promise.reject(abortError());
    if (request.signal?.aborted) return Promise.reject(abortError());
    const account = this.accountFor(request.accountKey, request.label);
    return new Promise<Lease>((resolve, reject) => {
      const waiter: Waiter = {
        priority: request.priority,
        seq: this.seq++,
        resolve,
        reject,
        signal: request.signal,
        enqueuedAt: Date.now()
      };
      if (request.signal) {
        waiter.onAbort = () => {
          this.removeWaiter(account, waiter);
          reject(abortError());
          this.pumpAll();
        };
        request.signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      const timeoutMs = this.settings.queueTimeoutMs;
      if (timeoutMs > 0) {
        waiter.timeout = setTimeout(() => {
          if (this.removeWaiter(account, waiter)) {
            reject(
              new QueueTimeoutError(
                `Request waited longer than ${Math.round(timeoutMs / 1000)}s in the provider queue without a free slot. The provider may be busy or rate-limited - try again shortly.`
              )
            );
          }
        }, timeoutMs);
      }
      account.queue.push(waiter);
      account.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      this.pumpAll();
      if (Date.now() < account.cooldownUntil) this.schedulePump(account);
    });
  }

  /** Records provider response headers for limit/cooldown awareness. */
  public observeHeaders(accountKey: string, headers: Record<string, string>): void {
    const account = this.accounts.get(accountKey);
    if (!account) return;
    const parsed: RateLimitHeaders = parseRateLimitHeaders(headers);
    if (
      parsed.limitRequests === undefined &&
      parsed.remainingRequests === undefined &&
      parsed.limitTokens === undefined &&
      parsed.remainingTokens === undefined &&
      parsed.resetMs === undefined
    ) {
      return;
    }
    account.headers = {
      limitRequests: parsed.limitRequests,
      remainingRequests: parsed.remainingRequests,
      limitTokens: parsed.limitTokens,
      remainingTokens: parsed.remainingTokens,
      resetMs: parsed.resetMs
    };
    // Exhausted request budget with a known reset window: pause new starts.
    if (parsed.remainingRequests === 0 && parsed.resetMs !== undefined) {
      const until = Date.now() + Math.min(parsed.resetMs, 10 * 60_000);
      if (until > account.cooldownUntil) account.cooldownUntil = until;
    }
  }

  /**
   * Applies a provider throttle signal (429 / Retry-After) to an account:
   * multiplicative AIMD decrease + cooldown so queued work doesn't storm a
   * provider that just said "slow down".
   */
  public noteThrottle(accountKey: string, retryAfterMs?: number): void {
    const account = this.accounts.get(accountKey);
    if (!account) return;
    account.throttledCount += 1;
    account.throttleStreak += 1;
    if (this.settings.concurrencyMode === "auto") {
      account.limitFloat = Math.max(1, account.limitFloat * 0.5);
    }
    const localBackoff = Math.min(30_000, 1000 * 2 ** Math.min(5, account.throttleStreak - 1));
    const wait = retryAfterMs !== undefined ? Math.max(0, retryAfterMs) : localBackoff;
    account.cooldownUntil = Math.max(account.cooldownUntil, Date.now() + wait);
    this.schedulePump(account);
  }

  /** Counts a scheduled retry (for health display). */
  public noteRetry(accountKey: string): void {
    const account = this.accounts.get(accountKey);
    if (account) account.retryCount += 1;
  }

  public stats(): ReliabilitySnapshot {
    const now = Date.now();
    const accounts = [...this.accounts.values()].map(account => this.toStats(account, now));
    accounts.sort((a, b) => a.label.localeCompare(b.label));
    return {
      accounts,
      globalActive: this.globalActive,
      globalMaxConcurrent: this.settings.globalMaxConcurrent,
      concurrencyMode: this.settings.concurrencyMode,
      generatedAt: now
    };
  }

  /** Resets counters/AIMD state (limits return to conservative start). */
  public clearStats(): void {
    for (const account of this.accounts.values()) {
      account.completedOk = 0;
      account.failed = 0;
      account.throttledCount = 0;
      account.retryCount = 0;
      account.totalLatencyMs = 0;
      account.lastLatencyMs = null;
      account.lastError = null;
      account.lastSuccessAt = null;
      account.throttleStreak = 0;
      account.limitFloat = INITIAL_AUTO_LIMIT;
      account.headers = undefined;
    }
  }

  public dispose(): void {
    this.disposed = true;
    for (const account of this.accounts.values()) {
      if (account.pumpTimer) clearTimeout(account.pumpTimer);
      for (const waiter of account.queue) {
        if (waiter.timeout) clearTimeout(waiter.timeout);
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
        waiter.reject(abortError());
      }
      account.queue = [];
    }
    this.accounts.clear();
    this.globalActive = 0;
  }

  // ------------------------------------------------------------- internals

  private accountFor(key: string, label: string): Account {
    let account = this.accounts.get(key);
    if (!account) {
      account = {
        key,
        label,
        queue: [],
        active: 0,
        limitFloat: INITIAL_AUTO_LIMIT,
        cooldownUntil: 0,
        throttleStreak: 0,
        completedOk: 0,
        failed: 0,
        throttledCount: 0,
        retryCount: 0,
        totalLatencyMs: 0,
        lastLatencyMs: null,
        lastError: null,
        lastSuccessAt: null
      };
      this.accounts.set(key, account);
    }
    account.label = label;
    return account;
  }

  private effectiveLimit(account: Account): number {
    if (this.settings.concurrencyMode === "manual") return this.settings.manualMaxConcurrent;
    return Math.max(1, Math.min(this.settings.autoMaxConcurrent, Math.floor(account.limitFloat)));
  }

  private removeWaiter(account: Account, waiter: Waiter): boolean {
    const index = account.queue.indexOf(waiter);
    if (index === -1) return false;
    account.queue.splice(index, 1);
    if (waiter.timeout) clearTimeout(waiter.timeout);
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
    return true;
  }

  private schedulePump(account: Account): void {
    if (account.pumpTimer) clearTimeout(account.pumpTimer);
    const delay = Math.max(0, account.cooldownUntil - Date.now());
    account.pumpTimer = setTimeout(() => {
      account.pumpTimer = undefined;
      this.pumpAll();
      // Timer may fire a hair early (clock granularity): if the account is
      // still cooling down and work is queued, re-arm instead of stranding
      // the waiter until its queue timeout.
      if (account.queue.length > 0 && Date.now() < account.cooldownUntil) {
        this.schedulePump(account);
      }
    }, Math.min(delay, 60_000));
  }

  /** Starts as many eligible waiters as limits allow, best priority first. */
  private pumpAll(): void {
    if (this.disposed) return;
    // Loop because each start can unlock the next decision.
    for (;;) {
      if (this.globalActive >= this.settings.globalMaxConcurrent) return;
      let best: { account: Account; waiter: Waiter } | null = null;
      const now = Date.now();
      for (const account of this.accounts.values()) {
        if (account.queue.length === 0) continue;
        if (now < account.cooldownUntil) continue;
        if (account.active >= this.effectiveLimit(account)) continue;
        const candidate = account.queue[0];
        // Queue is kept sorted on insert; head is this account's best.
        if (!best || candidate.priority < best.waiter.priority || (candidate.priority === best.waiter.priority && candidate.seq < best.waiter.seq)) {
          best = { account, waiter: candidate };
        }
      }
      if (!best) return;
      const { account, waiter } = best;
      this.removeWaiter(account, waiter);
      account.active += 1;
      this.globalActive += 1;
      const startedAt = Date.now();
      let released = false;
      const lease: Lease = {
        accountKey: account.key,
        release: (outcome: LeaseOutcome) => {
          if (released) return;
          released = true;
          account.active -= 1;
          this.globalActive -= 1;
          const latency = Date.now() - startedAt;
          switch (outcome.kind) {
            case "success": {
              account.completedOk += 1;
              account.totalLatencyMs += latency;
              account.lastLatencyMs = latency;
              account.lastSuccessAt = Date.now();
              account.throttleStreak = 0;
              if (this.settings.concurrencyMode === "auto") {
                // Additive increase: roughly +1 slot per `limit` successes.
                account.limitFloat = Math.min(this.settings.autoMaxConcurrent, account.limitFloat + 1 / Math.max(1, account.limitFloat));
              }
              break;
            }
            case "throttled": {
              account.failed += 1;
              account.lastLatencyMs = latency;
              account.lastError = { category: "throttled", status: 429, at: Date.now() };
              this.noteThrottle(account.key, outcome.retryAfterMs);
              break;
            }
            case "error": {
              account.failed += 1;
              account.lastLatencyMs = latency;
              account.lastError = { category: outcome.category ?? "error", status: outcome.status, at: Date.now() };
              if (this.settings.concurrencyMode === "auto") {
                account.limitFloat = Math.max(1, account.limitFloat * 0.85);
              }
              break;
            }
            case "aborted":
              break;
          }
          this.pumpAll();
        }
      };
      waiter.resolve(lease);
    }
  }

  private toStats(account: Account, now: number): AccountStats {
    const cooling = now < account.cooldownUntil;
    const recentError = account.lastError !== null && now - account.lastError.at < 120_000;
    const status: AccountStats["status"] = cooling
      ? "throttled"
      : recentError && account.lastSuccessAt !== null && (account.lastError?.at ?? 0) > account.lastSuccessAt
        ? "unavailable"
        : account.completedOk > 0 || account.active > 0 || account.queue.length > 0
          ? "healthy"
          : "idle";
    return {
      accountKey: account.key,
      label: account.label,
      status,
      active: account.active,
      queued: account.queue.length,
      limit: this.effectiveLimit(account),
      concurrencyMode: this.settings.concurrencyMode,
      cooldownUntil: cooling ? account.cooldownUntil : null,
      completedOk: account.completedOk,
      failed: account.failed,
      throttledCount: account.throttledCount,
      retryCount: account.retryCount,
      avgLatencyMs: account.completedOk > 0 ? Math.round(account.totalLatencyMs / account.completedOk) : 0,
      lastLatencyMs: account.lastLatencyMs,
      lastError: account.lastError,
      lastSuccessAt: account.lastSuccessAt,
      headers: account.headers
    };
  }
}
