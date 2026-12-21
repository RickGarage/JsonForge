/**
 * Owns the reliability stack (RateLimitManager + UsageTracker +
 * ReliableProviderClient) for one JS realm.
 *
 * Exactly one runtime exists per realm:
 * - Electron: in the MAIN process (AiBridge) - the renderer talks to it
 *   over IPC, so scheduling survives renderer reloads and covers every
 *   window. Events are forwarded to the renderer for notifications/UI.
 * - Web build: in the renderer (AiCredentialBridge) - same code, in-page.
 *
 * Settings flow one way: the UI-owned reliability store holds the canonical
 * ReliabilitySettings and pushes them here (IPC in Electron). The runtime
 * never reads storage itself, keeping it usable from the main process where
 * localStorage does not exist.
 */
import type {
  AiChatRequest,
  AiProviderConfig,
  AiStreamEvent,
  ReliabilitySettings
} from "../types";
import { resolveReliabilitySettings } from "../types";
import { RateLimitManager } from "./RateLimitManager";
import type { LeaseOutcome, ReliabilitySnapshot } from "./RateLimitManager";
import { ReliableProviderClient } from "./ReliableProviderClient";
import type { RawChatFn, ReliabilityEvent, RunContext } from "./ReliableProviderClient";
import { UsageTracker } from "./UsageTracker";
import type { DailyUsageSummary, UsageRecord } from "./UsageTracker";

export interface ReliabilitySnapshotBundle {
  manager: ReliabilitySnapshot;
  daily: DailyUsageSummary;
  /** Most recent usage records (newest last). */
  usageHistory: UsageRecord[];
  settings: ReliabilitySettings;
}

export interface ReliabilityRuntimeOptions {
  onEvent?(event: ReliabilityEvent): void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  rng?: () => number;
}

export class ReliabilityRuntime {
  public readonly manager: RateLimitManager;
  public readonly usage: UsageTracker;
  public readonly client: ReliableProviderClient;
  private settings: ReliabilitySettings = resolveReliabilitySettings();
  private readonly opts: ReliabilityRuntimeOptions;

  public constructor(opts: ReliabilityRuntimeOptions = {}) {
    this.opts = opts;
    this.manager = new RateLimitManager(this.settings);
    this.usage = new UsageTracker();
    this.client = new ReliableProviderClient({
      manager: this.manager,
      usage: this.usage,
      getSettings: () => this.settings,
      onEvent: event => opts.onEvent?.(event),
      now: opts.now,
      sleep: opts.sleep,
      rng: opts.rng
    });
  }

  /** Replaces settings (UI store is the source of truth). */
  public setSettings(settings: Partial<ReliabilitySettings>): void {
    this.settings = resolveReliabilitySettings({ ...this.settings, ...settings });
    this.manager.configure(this.settings);
  }

  public getSettings(): ReliabilitySettings {
    return { ...this.settings };
  }

  public streamChatCompletion(
    config: AiProviderConfig,
    request: AiChatRequest,
    raw: RawChatFn,
    options: { signal?: AbortSignal; context?: RunContext } = {}
  ): AsyncIterable<AiStreamEvent> {
    return this.client.streamChatCompletion(config, request, raw, options);
  }

  public async withLease<T>(
    config: AiProviderConfig,
    options: { priority: RunContext["priority"]; signal?: AbortSignal },
    fn: (helpers: { observeHeaders(headers: Record<string, string>): void }) => Promise<{ value: T; outcome: LeaseOutcome }>
  ): Promise<T> {
    return this.client.withLease(config, options, fn);
  }

  public accountKeyFor(config: AiProviderConfig): string {
    return this.client.accountKeyFor(config);
  }

  public snapshot(): ReliabilitySnapshotBundle {
    return {
      manager: this.manager.stats(),
      daily: this.usage.dailySummary(),
      usageHistory: this.usage.history(50),
      settings: this.getSettings()
    };
  }

  /** Clears counters and usage records (health-monitor "clear stats"). */
  public clearStats(): void {
    this.manager.clearStats();
    this.usage.clear();
  }

  public dispose(): void {
    this.manager.dispose();
  }
}
