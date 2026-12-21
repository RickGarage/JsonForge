/**
 * Renderer-side owner of AI reliability settings + live health/usage state.
 *
 * The canonical ReliabilitySettings live here (persisted to localStorage)
 * and are pushed to whichever realm runs the scheduler: the Electron main
 * process over IPC, or the in-page runtime in the web build. Reliability
 * events arriving from that realm are recorded into a history, turned into
 * Notification Center entries (rate-limited so throttling cannot spam),
 * and trigger a snapshot refresh for the health/usage panels.
 *
 * Event messages are built from fixed templates + provider labels/models
 * only - they never contain API keys, proxy passwords, auth headers or
 * prompt contents, so they are safe for history, notifications and the
 * "copy safe diagnostics" action.
 */
import { create } from "zustand";
import { aiBridge } from "./agentStore";
import { notifyApp } from "./notificationStore";
import type { ReliabilitySettings } from "../core/ai/types";
import { resolveReliabilitySettings } from "../core/ai/types";
import type { ReliabilityEvent } from "../core/ai/reliability/ReliableProviderClient";
import type { ReliabilitySnapshotBundle } from "../core/ai/reliability/ReliabilityRuntime";
import { runAgentCompatibilityTest } from "../core/ai/providers/TokenRouterCompatibility";
import type { CompatibilityReport } from "../core/ai/providers/TokenRouterCompatibility";

const STORAGE_KEY = "jsonforge.ai.reliability.v1";

export interface ReliabilityHistoryEntry {
  at: number;
  event: ReliabilityEvent;
}

interface ReliabilityUiState {
  initialized: boolean;
  settings: ReliabilitySettings;
  snapshot: ReliabilitySnapshotBundle | null;
  history: ReliabilityHistoryEntry[];
  compatTestingProviderId: string | null;
  compatReport: CompatibilityReport | null;

  init(): Promise<void>;
  setSettings(patch: Partial<ReliabilitySettings>): Promise<void>;
  refresh(): Promise<void>;
  clearStats(): Promise<void>;
  runCompatibilityTest(providerId: string): Promise<CompatibilityReport | null>;
  clearCompatReport(): void;
}

function loadSettings(): ReliabilitySettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return resolveReliabilitySettings(JSON.parse(raw) as Partial<ReliabilitySettings>);
  } catch {
    /* storage unavailable or corrupt - defaults */
  }
  return resolveReliabilitySettings();
}

function persistSettings(settings: ReliabilitySettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* memory-only session */
  }
}

// Anti-spam bookkeeping (module-level: survives store recreation in HMR).
const lastNotifyAt = new Map<string, number>();
const throttledProviders = new Set<string>();

function shouldNotify(key: string, cooldownMs: number): boolean {
  const now = Date.now();
  const last = lastNotifyAt.get(key) ?? 0;
  if (now - last < cooldownMs) return false;
  lastNotifyAt.set(key, now);
  return true;
}

let wired = false;

export const useReliabilityStore = create<ReliabilityUiState>((set, get) => {
  const handleEvent = (event: ReliabilityEvent): void => {
    set(state => ({
      history: [...state.history.slice(-119), { at: Date.now(), event }]
    }));
    try {
      switch (event.kind) {
        case "throttled": {
          throttledProviders.add(event.providerId);
          if (shouldNotify(`throttled:${event.providerId}`, 60_000)) {
            notifyApp({
              category: "provider",
              title: `${event.providerLabel} is throttling requests`,
              body: `${event.message} (model: ${event.model})`
            });
          }
          break;
        }
        case "retry-deferred": {
          if (shouldNotify(`deferred:${event.providerId}`, 60_000)) {
            notifyApp({
              category: "provider",
              title: "Long provider wait - retry deferred",
              body: event.message
            });
          }
          break;
        }
        case "recovered": {
          if (throttledProviders.has(event.providerId)) {
            throttledProviders.delete(event.providerId);
            notifyApp({
              category: "provider",
              title: `${event.providerLabel} recovered`,
              body: event.message
            });
          }
          break;
        }
        case "billing-blocked": {
          notifyApp({
            category: "error",
            title: "Billing limit reached",
            body: `${event.providerLabel} (model: ${event.model}): ${event.message}`,
            important: true
          });
          break;
        }
        case "auth-required": {
          notifyApp({
            category: "error",
            title: "API key rejected",
            body: `${event.providerLabel} (model: ${event.model}): ${event.message}`,
            important: true
          });
          break;
        }
        case "budget-warning": {
          notifyApp({
            category: "provider",
            title: "Token budget almost used up",
            body: event.message
          });
          break;
        }
        case "budget-blocked": {
          notifyApp({
            category: "error",
            title: "Token budget reached",
            body: event.message,
            important: true
          });
          break;
        }
        case "retry-scheduled":
          // History-only: the chat panel shows the countdown in place.
          break;
      }
    } catch {
      /* notifications are best-effort */
    }
    void get().refresh();
  };

  const syncToAgent = (settings: ReliabilitySettings): void => {
    // Lazy import keeps module graph one-directional at runtime:
    // reliabilityStore -> agentStore (agentStore never imports this store).
    void import("./agentStore").then(({ useAgentStore }) => {
      useAgentStore.getState().applyReliabilitySettings(settings);
    }).catch(() => undefined);
  };

  return {
    initialized: false,
    settings: loadSettings(),
    snapshot: null,
    history: [],
    compatTestingProviderId: null,
    compatReport: null,

    init: async () => {
      if (get().initialized) return;
      const settings = get().settings;
      if (!wired) {
        wired = true;
        aiBridge.onReliabilityEvent(handleEvent);
      }
      try {
        await aiBridge.setReliabilitySettings(settings);
      } catch {
        /* main process may not be ready yet; the next setSettings re-pushes */
      }
      syncToAgent(settings);
      set({ initialized: true });
      await get().refresh();
    },

    setSettings: async patch => {
      const next = resolveReliabilitySettings({ ...get().settings, ...patch });
      persistSettings(next);
      set({ settings: next });
      syncToAgent(next);
      try {
        await aiBridge.setReliabilitySettings(next);
      } catch {
        /* surfaced on next refresh */
      }
      await get().refresh();
    },

    refresh: async () => {
      try {
        const snapshot = await aiBridge.getReliabilitySnapshot();
        set({ snapshot });
      } catch {
        /* keep last snapshot */
      }
    },

    clearStats: async () => {
      try {
        const snapshot = await aiBridge.clearReliabilityStats();
        set({ snapshot, history: [] });
        lastNotifyAt.clear();
        throttledProviders.clear();
      } catch {
        /* noop */
      }
    },

    runCompatibilityTest: async providerId => {
      if (get().compatTestingProviderId) return null;
      const { useAgentStore } = await import("./agentStore");
      const provider = useAgentStore.getState().providers.find(p => p.id === providerId);
      if (!provider) return null;
      set({ compatTestingProviderId: providerId, compatReport: null });
      try {
        const report = await runAgentCompatibilityTest({
          providerId,
          model: provider.model,
          chat: (request, signal) => aiBridge.chat(providerId, request, signal, { priority: 4 })
        });
        set({ compatReport: report });
        // Persist the verified capability profile on the provider config.
        // Untouched fields (incl. the redacted proxy URL, whose password the
        // stores preserve) round-trip through the normal save path.
        const { hasApiKey: _h, secure: _s, proxyMode: _pm, credentialFingerprint: _cf, ...configFields } = provider;
        await useAgentStore.getState().saveProvider({
          ...configFields,
          capabilities: report.profile,
          lastCompatibilityTestAt: report.testedAt
        });
        return report;
      } catch (error) {
        set({
          compatReport: {
            providerId,
            model: provider.model,
            testedAt: Date.now(),
            probes: [],
            profile: {},
            verdict: "incompatible",
            summary: `Compatibility test could not run: ${error instanceof Error ? error.message : String(error)}`
          }
        });
        return null;
      } finally {
        set({ compatTestingProviderId: null });
        await get().refresh();
      }
    },

    clearCompatReport: () => set({ compatReport: null })
  };
});

/** Builds a redacted, copy-safe diagnostics text (no secrets, no prompts). */
export function buildSafeDiagnostics(state: {
  settings: ReliabilitySettings;
  snapshot: ReliabilitySnapshotBundle | null;
  history: ReliabilityHistoryEntry[];
}): string {
  const lines: string[] = [
    "JsonForge AI reliability diagnostics",
    `Generated: ${new Date().toISOString()}`,
    "",
    "Settings:",
    JSON.stringify(state.settings, null, 2),
    ""
  ];
  if (state.snapshot) {
    lines.push("Provider accounts (observed only):");
    for (const account of state.snapshot.manager.accounts) {
      lines.push(
        `- ${account.label} [${account.accountKey}] status=${account.status} active=${account.active} queued=${account.queued} ` +
          `limit=${account.limit} ok=${account.completedOk} failed=${account.failed} throttled=${account.throttledCount} retries=${account.retryCount} ` +
          `avgLatencyMs=${account.avgLatencyMs}` +
          (account.cooldownUntil ? ` cooldownUntil=${new Date(account.cooldownUntil).toISOString()}` : "") +
          (account.lastError ? ` lastError=${account.lastError.category}${account.lastError.status ? ` HTTP${account.lastError.status}` : ""}` : "")
      );
    }
    lines.push(
      "",
      `Daily usage (${state.snapshot.daily.date}): total=${state.snapshot.daily.totalTokens} ` +
        `(confirmed=${state.snapshot.daily.confirmedTokens}, estimated=${state.snapshot.daily.estimatedTokens}, retryOverhead=${state.snapshot.daily.retryOverheadTokens}) requests=${state.snapshot.daily.requests}`
    );
  }
  lines.push("", "Recent reliability events:");
  for (const entry of state.history.slice(-30)) {
    const e = entry.event;
    lines.push(
      `- ${new Date(entry.at).toISOString()} ${e.kind} provider=${e.providerLabel} model=${e.model}` +
        (e.category ? ` category=${e.category}` : "") +
        (e.attempt ? ` attempt=${e.attempt}/${e.maxAttempts ?? "?"}` : "") +
        (e.nextRetryAt ? ` nextRetry=${new Date(e.nextRetryAt).toISOString()}` : "") +
        ` - ${e.message}`
    );
  }
  return lines.join("\n");
}
