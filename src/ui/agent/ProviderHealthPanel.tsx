/**
 * Provider health + usage panel (Part 6 / Part 8).
 *
 * Shows ONLY observed metrics from the central RateLimitManager/UsageTracker:
 * connection state, active/queued requests, effective concurrency limit,
 * recent errors, 429 counts, retries, latencies, cooldowns and token usage
 * split into provider-confirmed vs locally-estimated. No fabricated scores,
 * no API keys, no prompt contents - ever.
 */
import { useEffect, useState } from "react";
import { Activity, ClipboardCopy, Eraser } from "lucide-react";
import { useAgentStore } from "../../state/agentStore";
import { buildSafeDiagnostics, useReliabilityStore } from "../../state/reliabilityStore";
import type { ProviderErrorCategory } from "../../core/ai/types";
import { estimateCostUsd } from "../../core/ai/reliability/UsageTracker";
import type { AccountStats } from "../../core/ai/reliability/RateLimitManager";

export function providerErrorCategoryLabel(category: ProviderErrorCategory | string | null | undefined): string {
  switch (category) {
    case "throttled":
      return "Rate limited (throttled)";
    case "billing":
      return "Billing / balance limit";
    case "auth":
      return "Authentication failed";
    case "permission":
      return "Permission denied";
    case "not-found":
      return "Endpoint or model not found";
    case "invalid-request":
      return "Request rejected";
    case "server":
      return "Provider server error";
    case "network":
      return "Network failure";
    case "cancelled":
      return "Cancelled";
    case "protocol":
      return "Unexpected provider response";
    default:
      return "Provider error";
  }
}

function statusPill(status: AccountStats["status"]): { label: string; className: string } {
  switch (status) {
    case "healthy":
      return { label: "Healthy", className: "jf-pill jf-pill--on" };
    case "throttled":
      return { label: "Throttled", className: "jf-pill jf-pill--warn" };
    case "unavailable":
      return { label: "Unavailable", className: "jf-pill jf-pill--off" };
    default:
      return { label: "Idle", className: "jf-pill" };
  }
}

function formatCountdown(ms: number): string {
  if (ms <= 0) return "now";
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

export function ProviderHealthPanel() {
  const snapshot = useReliabilityStore(s => s.snapshot);
  const settings = useReliabilityStore(s => s.settings);
  const history = useReliabilityStore(s => s.history);
  const refresh = useReliabilityStore(s => s.refresh);
  const clearStats = useReliabilityStore(s => s.clearStats);
  const init = useReliabilityStore(s => s.init);
  const providers = useAgentStore(s => s.providers);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void init();
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [init, refresh]);

  const copyDiagnostics = async () => {
    const text = buildSafeDiagnostics({ settings, snapshot, history });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  // Estimated cost only from records that carry provider-confirmed splits
  // AND a provider config with explicit pricing. Never invented pricing.
  const costByProvider = new Map<string, number>();
  if (snapshot) {
    for (const provider of providers) {
      if (provider.inputPricePer1M === undefined && provider.outputPricePer1M === undefined) continue;
      let cost = 0;
      let any = false;
      for (const record of snapshot.usageHistory) {
        if (record.providerId !== provider.id || !record.confirmed) continue;
        const one = estimateCostUsd(provider, record.promptTokens, record.completionTokens);
        if (one !== undefined) {
          cost += one;
          any = true;
        }
      }
      if (any) costByProvider.set(provider.id, cost);
    }
  }

  const accounts = snapshot?.manager.accounts ?? [];
  const daily = snapshot?.daily;
  const now = Date.now();

  return (
    <div className="jf-health" aria-label="Provider health">
      <div className="jf-health__head">
        <span className="jf-health__title">
          <Activity size={13} strokeWidth={2} /> Provider health
        </span>
        <span className="jf-health__actions">
          <button type="button" className="jf-btn jf-btn--ghost jf-health__btn" onClick={() => void copyDiagnostics()} title="Copy redacted diagnostics (no keys, no prompts)">
            <ClipboardCopy size={12} strokeWidth={2} /> {copied ? "Copied" : "Diagnostics"}
          </button>
          <button type="button" className="jf-btn jf-btn--ghost jf-health__btn" onClick={() => void clearStats()} title="Clear observed statistics">
            <Eraser size={12} strokeWidth={2} /> Clear stats
          </button>
        </span>
      </div>

      {!snapshot ? (
        <div className="jf-health__empty">No provider traffic observed yet this session.</div>
      ) : (
        <>
          {accounts.length === 0 && <div className="jf-health__empty">No provider traffic observed yet this session.</div>}
          {accounts.map(account => {
            const pill = statusPill(account.status);
            const cooldownMs = account.cooldownUntil ? account.cooldownUntil - now : 0;
            return (
              <div key={account.accountKey} className="jf-health__account">
                <div className="jf-health__account-head">
                  <span className="jf-health__account-name">{account.label}</span>
                  <span className={pill.className}>{pill.label}</span>
                </div>
                <div className="jf-health__metrics">
                  <span>
                    Active <strong>{account.active}</strong> · Queued <strong>{account.queued}</strong> · Limit{" "}
                    <strong>{account.limit}</strong>
                    {account.concurrencyMode === "auto" ? " (auto)" : " (manual)"}
                  </span>
                  <span>
                    OK <strong>{account.completedOk}</strong> · Failed <strong>{account.failed}</strong> · 429s{" "}
                    <strong>{account.throttledCount}</strong> · Retries <strong>{account.retryCount}</strong>
                  </span>
                  <span>
                    Avg latency <strong>{account.completedOk > 0 ? `${account.avgLatencyMs} ms` : "—"}</strong>
                    {account.lastLatencyMs !== null ? ` · last ${account.lastLatencyMs} ms` : ""}
                  </span>
                  {cooldownMs > 0 && (
                    <span className="jf-health__cooldown">Cooling down — next request in {formatCountdown(cooldownMs)}</span>
                  )}
                  {account.lastError && (
                    <span>
                      Last error: {providerErrorCategoryLabel(account.lastError.category)}
                      {account.lastError.status ? ` (HTTP ${account.lastError.status})` : ""}
                    </span>
                  )}
                  {account.headers?.remainingRequests !== undefined && (
                    <span>
                      Provider-reported remaining: <strong>{account.headers.remainingRequests}</strong> requests
                      {account.headers.limitRequests !== undefined ? ` / ${account.headers.limitRequests}` : ""}
                      {account.headers.remainingTokens !== undefined
                        ? ` · ${account.headers.remainingTokens}${account.headers.limitTokens !== undefined ? ` / ${account.headers.limitTokens}` : ""} tokens`
                        : ""}
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {daily && (
            <div className="jf-health__daily">
              <div className="jf-health__daily-head">
                Today ({daily.date}): <strong>{daily.totalTokens.toLocaleString()}</strong> tokens · {daily.requests} requests
              </div>
              <div className="jf-health__metrics">
                <span>
                  Confirmed <strong>{daily.confirmedTokens.toLocaleString()}</strong> · Estimated{" "}
                  <strong>{daily.estimatedTokens.toLocaleString()}</strong> · Retry overhead{" "}
                  <strong>{daily.retryOverheadTokens.toLocaleString()}</strong>
                </span>
                {daily.byProvider.map(row => (
                  <span key={row.providerId}>
                    {row.label}: {row.tokens.toLocaleString()} tokens ({row.requests} req)
                    {costByProvider.has(row.providerId)
                      ? ` · ≈ $${costByProvider.get(row.providerId)!.toFixed(4)} (confirmed usage × configured pricing)`
                      : ""}
                  </span>
                ))}
                {settings.dailyTokenBudget > 0 && (
                  <span>
                    Daily budget: {daily.totalTokens.toLocaleString()} / {settings.dailyTokenBudget.toLocaleString()}
                  </span>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
