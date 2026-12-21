// @vitest-environment jsdom
/**
 * Provider health panel + reliability store UI behaviour:
 * - seeded observed stats render (status pill, queue/limit metrics,
 *   cooldown countdown, confirmed-vs-estimated daily usage);
 * - "Copy safe diagnostics" yields redacted text (no keys anywhere);
 * - clear-stats empties the panel via the real (web) runtime;
 * - reliability settings push through to the agent's limits.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderHealthPanel } from "../agent/ProviderHealthPanel";
import { buildSafeDiagnostics, useReliabilityStore } from "../../state/reliabilityStore";
import { agentService } from "../../state/agentStore";
import type { ReliabilitySnapshotBundle } from "../../core/ai/reliability/ReliabilityRuntime";

function seededBundle(): ReliabilitySnapshotBundle {
  return {
    manager: {
      accounts: [
        {
          accountKey: "acct:deadbeef",
          label: "TokenRouter",
          status: "throttled",
          active: 1,
          queued: 2,
          limit: 2,
          concurrencyMode: "auto",
          cooldownUntil: Date.now() + 45_000,
          completedOk: 12,
          failed: 3,
          throttledCount: 2,
          retryCount: 1,
          avgLatencyMs: 840,
          lastLatencyMs: 910,
          lastError: { category: "throttled", status: 429, at: Date.now() - 1000 },
          lastSuccessAt: Date.now() - 5000,
          headers: { limitRequests: 60, remainingRequests: 0 }
        }
      ],
      globalActive: 1,
      globalMaxConcurrent: 8,
      concurrencyMode: "auto",
      generatedAt: Date.now()
    },
    daily: {
      date: "2026-12-21",
      totalTokens: 15_649,
      confirmedTokens: 12_000,
      estimatedTokens: 3_649,
      requests: 15,
      retryOverheadTokens: 0,
      byProvider: [{ providerId: "p1", label: "TokenRouter", tokens: 15_649, requests: 15 }]
    },
    usageHistory: [],
    settings: useReliabilityStore.getState().settings
  };
}

beforeEach(() => {
  useReliabilityStore.setState({ initialized: true, snapshot: seededBundle(), history: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ProviderHealthPanel", () => {
  it("renders observed account state, cooldown and usage split", () => {
    render(<ProviderHealthPanel />);
    expect(screen.getByText("TokenRouter")).toBeTruthy();
    expect(screen.getByText("Throttled")).toBeTruthy();
    expect(screen.getByText(/Cooling down/)).toBeTruthy();
    expect(screen.getByText(/429s/)).toBeTruthy();
    expect(screen.getByText(/12,000/)).toBeTruthy(); // confirmed tokens
    expect(screen.getByText(/3,649/)).toBeTruthy(); // estimated tokens
    expect(screen.getByText(/remaining:/)).toBeTruthy();
  });

  it("copies safe diagnostics without any secret material", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<ProviderHealthPanel />);
    fireEvent.click(screen.getByText("Diagnostics"));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const text = writeText.mock.calls[0][0] as string;
    expect(text).toContain("JsonForge AI reliability diagnostics");
    expect(text).toContain("TokenRouter");
    expect(text).not.toContain("sk-");
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain("password");
    expect(screen.getByText("Copied")).toBeTruthy();
  });

  it("clear stats empties observed counters", async () => {
    render(<ProviderHealthPanel />);
    fireEvent.click(screen.getByText("Clear stats"));
    await waitFor(() => {
      expect(screen.queryByText("Throttled")).toBeNull();
    });
  });
});

describe("reliability store wiring", () => {
  it("pushes maxTurns etc. into the agent service settings", async () => {
    useReliabilityStore.setState({ initialized: false });
    await useReliabilityStore.getState().init();
    await useReliabilityStore.getState().setSettings({ maxTurns: 7, maxToolCallsPerTask: 42 });
    await waitFor(() => {
      expect(agentService.getSettings().maxIterations).toBe(7);
    });
    expect(agentService.getSettings().maxToolCallsPerTask).toBe(42);
    // Restore defaults so other files sharing state stay predictable.
    await useReliabilityStore.getState().setSettings({ maxTurns: 24, maxToolCallsPerTask: 200 });
  });

  it("builds diagnostics text from snapshot + history only", () => {
    const text = buildSafeDiagnostics({
      settings: useReliabilityStore.getState().settings,
      snapshot: seededBundle(),
      history: [
        {
          at: Date.now(),
          event: {
            kind: "retry-deferred",
            providerId: "p1",
            providerLabel: "TokenRouter",
            model: "deepseek/deepseek-v4.1-flash-1214-free",
            message: "The provider asked for a long wait (5m)."
          }
        }
      ]
    });
    expect(text).toContain("retry-deferred");
    expect(text).toContain("cooldownUntil=");
    expect(text.toLowerCase()).not.toContain("api_key");
  });
});
