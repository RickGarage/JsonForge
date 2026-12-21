/**
 * Reliable streaming client: wraps the raw provider transport with the
 * central RateLimitManager (scheduling/adaptive concurrency/cooldowns),
 * the RetryManager policy (classification/backoff/Retry-After) and usage
 * accounting. Used for ALL provider traffic in both the renderer (web
 * build) and the Electron main process, so behaviour is identical and the
 * manager's view of "what happened" is complete.
 *
 * HARD RULES (see spec Part 4):
 * - A retry re-issues the byte-identical request through the SAME
 *   configured provider, model, credentials and proxy. Provider fallback,
 *   model switching and credential/proxy rotation are not implemented -
 *   anywhere, not even as an option.
 * - Once any content (text or tool calls) has streamed, a failure is NEVER
 *   auto-replayed: the stream may have side effects upstream and the
 *   partial output is preserved so the agent/user decides what happens.
 * - Cancellation (user stop) is always honoured immediately, including
 *   while waiting in queue or during a retry delay.
 */
import type {
  AiChatRequest,
  AiProviderConfig,
  AiStreamEvent,
  AiTokenUsage,
  ProviderErrorCategory,
  ReliabilitySettings
} from "../types";
import { resolveReliabilitySettings } from "../types";
import { credentialFingerprint } from "../types";
import { describeAiError } from "../types";
import { RateLimitManager } from "./RateLimitManager";
import type { AccountKeyInput, Lease, LeaseOutcome, ReliabilitySnapshot } from "./RateLimitManager";
import { accountKeyOf } from "./RateLimitManager";
import {
  classifyProviderError,
  computeRetryDelay,
  isAbortError,
  parseRateLimitHeaders,
  sleepAbortable
} from "./RetryManager";
import type { ProviderErrorInfo } from "./RetryManager";
import { UsageTracker, estimateRequestTokens, estimateResponseTokens, usageTotal } from "./UsageTracker";

/** One raw provider request attempt (the pre-existing transport). */
export type RawChatFn = (
  config: AiProviderConfig,
  request: AiChatRequest,
  signal?: AbortSignal
) => AsyncIterable<AiStreamEvent>;

export interface ReliabilityEvent {
  kind:
    | "retry-scheduled"
    | "retry-deferred"
    | "auth-required"
    | "billing-blocked"
    | "budget-warning"
    | "budget-blocked"
    | "throttled"
    | "recovered";
  providerId: string;
  providerLabel: string;
  model: string;
  category?: ProviderErrorCategory;
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  nextRetryAt?: number;
  message: string;
  taskId?: string;
}

export interface ReliableClientOptions {
  manager: RateLimitManager;
  usage: UsageTracker;
  /** Latest settings accessor (options are re-read per request). */
  getSettings(): Partial<ReliabilitySettings>;
  onEvent?(event: ReliabilityEvent): void;
  /** Injectable for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  rng?: () => number;
}

export interface RunContext {
  priority: 1 | 2 | 3 | 4 | 5;
  taskId?: string;
  /** Run this request through the budget check/record pipeline. */
  trackUsage?: boolean;
}

export interface AttemptInfo {
  attempt: number;
  /** Text/tool content observed from the provider in this attempt. */
  contentStarted: boolean;
  /** Tool calls observed (already executed by the agent when true). */
  toolCallsObserved: number;
}

/** Extends the raw stream with everything the reliability layer learned. */
export type ReliableStreamEvent = AiStreamEvent & { attempt?: number };

export class ReliableProviderClient {
  private readonly opts: ReliableClientOptions;

  public constructor(opts: ReliableClientOptions) {
    this.opts = opts;
  }

  private settings(): ReliabilitySettings {
    return resolveReliabilitySettings(this.opts.getSettings());
  }

  /** Account grouping key for a (full, secret-bearing) provider config. */
  public accountKeyFor(config: AiProviderConfig): string {
    return accountKeyOf({
      providerId: config.id,
      label: config.name,
      baseUrl: config.baseUrl,
      credentialFingerprint: credentialFingerprint(config.baseUrl, config.apiKey)
    });
  }

  public stats(): ReliabilitySnapshot {
    return this.opts.manager.stats();
  }

  /**
   * Streams one chat completion with scheduling + bounded safe retries.
   * Yields the same event shapes as the raw client plus `meta`, `usage`
   * and `retry-status` events for the health monitor / UI.
   */
  public async *streamChatCompletion(
    config: AiProviderConfig,
    request: AiChatRequest,
    raw: RawChatFn,
    options: { signal?: AbortSignal; context?: RunContext } = {}
  ): AsyncGenerator<ReliableStreamEvent> {
    const settings = this.settings();
    const { manager, usage } = this.opts;
    const label = config.name || config.id;
    const accountKey = this.accountKeyFor(config);
    const signal = options.signal;
    const context = options.context ?? { priority: 1 };
    const trackUsage = context.trackUsage !== false;
    const now = this.opts.now ?? Date.now;
    const sleep = this.opts.sleep ?? sleepAbortable;
    const rng = this.opts.rng ?? Math.random;

    // ------------------------------------------------------------ budgets
    const estimatedPrompt = estimateRequestTokens(request);
    if (trackUsage) {
      const check = usage.checkBudgets({
        taskId: context.taskId,
        taskTokenBudget: settings.taskTokenBudget,
        dailyTokenBudget: settings.dailyTokenBudget,
        warningRatio: settings.budgetWarningRatio,
        expectedNext: estimatedPrompt
      });
      if (check.warning) {
        this.opts.onEvent?.({
          kind: "budget-warning",
          providerId: config.id,
          providerLabel: label,
          model: config.model,
          message:
            check.warningScope === "daily"
              ? `Daily token budget is at ${Math.round(check.verdict.ratio * 100)}% - requests will pause when it runs out.`
              : `Task token budget is at ${Math.round(check.verdict.ratio * 100)}%.`,
          taskId: context.taskId
        });
      }
      if (!check.verdict.allowed) {
        this.opts.onEvent?.({
          kind: "budget-blocked",
          providerId: config.id,
          providerLabel: label,
          model: config.model,
          message: check.verdict.reason ?? "Token budget reached.",
          taskId: context.taskId
        });
        yield { type: "error", message: check.verdict.reason ?? "Token budget reached.", category: "invalid-request", safeToReplay: false };
        return;
      }
    }

    const maxAttempts = settings.autoRetryEnabled ? Math.max(1, settings.maxAttempts) : 1;
    let attempt = 0;

    while (attempt < maxAttempts) {
      attempt += 1;
      if (signal?.aborted) {
        yield { type: "error", message: "Request cancelled.", category: "cancelled", safeToReplay: false };
        return;
      }

      let lease: Lease | null = null;
      try {
        lease = await manager.acquire({
          accountKey,
          label,
          priority: context.priority,
          signal
        });
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          yield { type: "error", message: "Request cancelled.", category: "cancelled", safeToReplay: false };
          return;
        }
        // Queue timeout etc. - surfaced immediately (queueing already waited).
        yield { type: "error", message: describeAiError(error), category: "network", safeToReplay: true };
        return;
      }

      let contentStarted = false;
      let toolCallsObserved = 0;
      let streamedText = "";
      let streamedToolJson = "";
      let confirmedUsage: AiTokenUsage | undefined;
      let failure: { info: ProviderErrorInfo; status?: number; message: string; retryAfterMs?: number } | null = null;
      let streamCompleted = false;
      let sawDone = false;

      try {
        const metaSeen = { current: false };
        for await (const event of raw(config, request, signal)) {
          if (event.type === "meta") {
            metaSeen.current = true;
            manager.observeHeaders(accountKey, event.headers);
            yield { ...event, attempt };
            continue;
          }
          if (event.type === "usage") {
            confirmedUsage = event.usage;
            yield { ...event, attempt };
            continue;
          }
          if (event.type === "text-delta") {
            contentStarted = true;
            streamedText += event.delta;
            yield { ...event, attempt };
            continue;
          }
          if (event.type === "tool-calls") {
            contentStarted = true;
            toolCallsObserved += event.calls.length;
            streamedToolJson += JSON.stringify(event.calls.map(c => ({ name: c.name, arguments: c.arguments })));
            yield { ...event, attempt };
            continue;
          }
          if (event.type === "error") {
            const info = classifyProviderError({
              status: event.status,
              message: event.message,
              networkError: event.category === "network",
              cancelled: event.category === "cancelled" || signal?.aborted === true
            });
            failure = {
              info,
              status: event.status,
              message: event.message,
              retryAfterMs: event.retryAfterMs ?? (info.category === "throttled" ? undefined : undefined)
            };
            continue;
          }
          if (event.type === "done") {
            streamCompleted = true;
            sawDone = true;
            yield { ...event, attempt };
            continue;
          }
          yield { ...event, attempt };
        }
        if (!failure && !sawDone && !contentStarted && !signal?.aborted) {
          // Stream ended without done/error/content: treat as a protocol
          // failure that is safe to replay (nothing was produced).
          failure = {
            info: {
              category: "protocol",
              retryable: true,
              action: "retry",
              summary: "Provider ended the response without completing it."
            },
            message: "Provider ended the response without completing it.",
            status: undefined
          };
        }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          lease.release({ kind: "aborted" });
          yield { type: "error", message: "Request cancelled.", category: "cancelled", safeToReplay: false };
          return;
        }
        const info = classifyProviderError({ message: describeAiError(error), networkError: true });
        failure = { info, message: describeAiError(error), status: undefined };
      }

      // -------------------------------------------------------- success path
      if (!failure) {
        lease.release({ kind: "success" });
        if (trackUsage) {
          const est = estimatedPrompt + estimateResponseTokens(streamedText, streamedToolJson);
          const totals = usageTotal(confirmedUsage, est);
          usage.record({
            providerId: config.id,
            providerLabel: label,
            model: config.model,
            confirmed: totals.confirmed,
            promptTokens: totals.prompt,
            completionTokens: totals.completion,
            totalTokens: totals.total,
            retryOverhead: attempt > 1,
            at: now(),
            taskId: context.taskId
          });
        }
        if (attempt > 1) {
          this.opts.onEvent?.({
            kind: "recovered",
            providerId: config.id,
            providerLabel: label,
            model: config.model,
            attempt,
            maxAttempts,
            message: `Recovered after ${attempt - 1} retry attempt(s) on the same provider and model.`
          });
        }
        return;
      }

      // -------------------------------------------------------- failure path
      const { info, message, status, retryAfterMs } = failure;
      const safeToReplay = !contentStarted;
      const isThrottle = info.category === "throttled";
      const headerRetryAfter = retryAfterMs; // (raw client may attach it)
      const effectiveRetryAfter = isThrottle ? headerRetryAfter : retryAfterMs;

      if (isThrottle) {
        // The lease release below applies the throttle accounting/cooldown
        // centrally - do not also call noteThrottle here (double-counting).
        this.opts.onEvent?.({
          kind: "throttled",
          providerId: config.id,
          providerLabel: label,
          model: config.model,
          category: info.category,
          attempt,
          message: info.summary,
          taskId: context.taskId
        });
        lease.release({ kind: "throttled", retryAfterMs: effectiveRetryAfter });
      } else {
        lease.release({ kind: "error", category: info.category, status });
      }

      if (info.category === "billing") {
        this.opts.onEvent?.({
          kind: "billing-blocked",
          providerId: config.id,
          providerLabel: label,
          model: config.model,
          category: info.category,
          message: info.summary,
          taskId: context.taskId
        });
      }
      if (info.category === "auth") {
        this.opts.onEvent?.({
          kind: "auth-required",
          providerId: config.id,
          providerLabel: label,
          model: config.model,
          category: info.category,
          message: info.summary,
          taskId: context.taskId
        });
      }

      const attemptsLeft = attempt < maxAttempts;
      const canAutoRetry = settings.autoRetryEnabled && attemptsLeft && info.retryable && safeToReplay;

      yield {
        type: "error",
        message,
        status,
        category: info.category,
        retryAfterMs: effectiveRetryAfter,
        safeToReplay,
        attempt
      };

      if (!canAutoRetry) return;

      const delay = computeRetryDelay({ attempt, settings, retryAfterMs: effectiveRetryAfter, rng });
      const nextRetryAt = now() + delay.delayMs;
      if (delay.deferred) {
        this.opts.onEvent?.({
          kind: "retry-deferred",
          providerId: config.id,
          providerLabel: label,
          model: config.model,
          category: info.category,
          attempt: attempt + 1,
          maxAttempts,
          delayMs: delay.delayMs,
          nextRetryAt,
          message: `The provider asked for a long wait (${formatDelay(delay.delayMs)}). JsonForge will not sleep that long automatically - use Retry when ready; the same provider, model and proxy will be used.`,
          taskId: context.taskId
        });
        return;
      }

      manager.noteRetry(accountKey);
      this.opts.onEvent?.({
        kind: "retry-scheduled",
        providerId: config.id,
        providerLabel: label,
        model: config.model,
        category: info.category,
        attempt: attempt + 1,
        maxAttempts,
        delayMs: delay.delayMs,
        nextRetryAt,
        message: `Retrying in ${formatDelay(delay.delayMs)} (attempt ${attempt + 1}/${maxAttempts}) - same provider, model and proxy.`,
        taskId: context.taskId
      });
      yield {
        type: "retry-status",
        attempt: attempt + 1,
        maxAttempts,
        delayMs: delay.delayMs,
        category: info.category,
        message: `Retrying in ${formatDelay(delay.delayMs)} (attempt ${attempt + 1}/${maxAttempts})...`
      };

      try {
        await sleep(delay.delayMs, signal);
      } catch {
        yield { type: "error", message: "Request cancelled.", category: "cancelled", safeToReplay: false };
        return;
      }
      // loop continues with the identical request
    }
  }

  /**
   * Runs a non-streaming provider operation (connection test, compatibility
   * probe) under the same scheduler: acquires a lease at a priority,
   * observes any response headers the operation captured, then releases
   * with the outcome the operation reports. No retries happen here - a
   * probe is a single attempt by design (it exists to MEASURE behaviour).
   */
  public async withLease<T>(
    config: AiProviderConfig,
    options: { priority: RunContext["priority"]; signal?: AbortSignal },
    fn: (helpers: { observeHeaders(headers: Record<string, string>): void }) => Promise<{ value: T; outcome: LeaseOutcome }>
  ): Promise<T> {
    const label = config.name || config.id;
    const accountKey = this.accountKeyFor(config);
    const lease = await this.opts.manager.acquire({
      accountKey,
      label,
      priority: options.priority,
      signal: options.signal
    });
    try {
      const { value, outcome } = await fn({
        observeHeaders: headers => this.opts.manager.observeHeaders(accountKey, headers)
      });
      lease.release(outcome);
      return value;
    } catch (error) {
      lease.release(isAbortError(error) || options.signal?.aborted ? { kind: "aborted" } : { kind: "error", category: "network" });
      throw error;
    }
  }

  /** Streams with retry handling and returns the final reply text (tests). */
  public async *collectReply(
    config: AiProviderConfig,
    request: AiChatRequest,
    raw: RawChatFn,
    options: { signal?: AbortSignal; context?: RunContext } = {}
  ): AsyncGenerator<{ text: string; toolCalls: unknown[]; error?: string }> {
    let text = "";
    const toolCalls: unknown[] = [];
    let error: string | undefined;
    for await (const event of this.streamChatCompletion(config, request, raw, options)) {
      if (event.type === "text-delta") text += event.delta;
      else if (event.type === "tool-calls") toolCalls.push(...event.calls);
      else if (event.type === "error") error = event.message;
    }
    yield { text, toolCalls, error };
  }
}

export function formatDelay(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`;
}

export { parseRateLimitHeaders };
