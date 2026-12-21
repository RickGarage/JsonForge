/**
 * Token usage + budget accounting for provider requests.
 *
 * Two kinds of numbers are tracked and NEVER conflated in the UI:
 * - provider-confirmed usage: token counts a provider reported (e.g. via
 *   `stream_options.include_usage` final chunks). Stored verbatim.
 * - estimated usage: locally computed from request/response sizes when a
 *   provider reports nothing. An estimate is labelled as such everywhere.
 *
 * Budgets are enforced on the best available number (confirmed preferred,
 * estimate fallback) per task/conversation/provider and per day. Costs are
 * computed only when the provider config carries explicit per-1M pricing
 * (user- or catalog-supplied); JsonForge never invents pricing.
 */
import type { AiChatRequest, AiProviderConfig, AiTokenUsage } from "../types";

export interface UsageRecord {
  providerId: string;
  providerLabel: string;
  model: string;
  /** Where the numbers came from. */
  confirmed: boolean;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens: number;
  /** From a retry (attempt > 1) - counts as retry overhead in reports. */
  retryOverhead: boolean;
  at: number;
  /** Task/run id when tracked inside an agent task. */
  taskId?: string;
}

export interface BudgetVerdict {
  allowed: boolean;
  reason?: string;
  /** Which budget (task vs daily) is binding, for messaging. */
  scope?: "task" | "daily";
  used: number;
  limit: number;
  ratio: number;
}

export interface BudgetCheck {
  verdict: BudgetVerdict;
  /** True exactly once when crossing the warning ratio (callers notify). */
  warning: boolean;
  warningScope?: "task" | "daily";
  warningRatio: number;
}

export function estimateTokens(text: string): number {
  // ~4 chars/token is the usual rough rule for English/code; calibrated
  // conservatively (over-estimates slightly) so budgets err on the safe side.
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateRequestTokens(request: AiChatRequest): number {
  let tokens = 0;
  for (const message of request.messages) {
    if (typeof message.content === "string") tokens += estimateTokens(message.content);
    if (message.toolCalls) {
      for (const call of message.toolCalls) {
        tokens += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.arguments ?? {}));
      }
    }
  }
  for (const tool of request.tools ?? []) {
    tokens += estimateTokens(tool.name) + estimateTokens(tool.description) + estimateTokens(JSON.stringify(tool.parameters ?? {}));
  }
  return tokens;
}

export function estimateResponseTokens(text: string, toolCallsJson = ""): number {
  return estimateTokens(text) + (toolCallsJson ? estimateTokens(toolCallsJson) : 0);
}

export function usageTotal(usage: AiTokenUsage | undefined, estimatedFallback: number): { total: number; confirmed: boolean; prompt?: number; completion?: number } {
  if (usage && (usage.totalTokens !== undefined || usage.promptTokens !== undefined)) {
    const prompt = usage.promptTokens;
    const completion = usage.completionTokens;
    const total = usage.totalTokens ?? (prompt ?? 0) + (completion ?? 0);
    return { total, confirmed: true, prompt, completion };
  }
  return { total: estimatedFallback, confirmed: false };
}

export function estimateCostUsd(
  config: Pick<AiProviderConfig, "inputPricePer1M" | "outputPricePer1M">,
  promptTokens: number | undefined,
  completionTokens: number | undefined
): number | undefined {
  if (config.inputPricePer1M === undefined && config.outputPricePer1M === undefined) return undefined;
  const input = (promptTokens ?? 0) * (config.inputPricePer1M ?? 0);
  const output = (completionTokens ?? 0) * (config.outputPricePer1M ?? 0);
  return (input + output) / 1_000_000;
}

export interface DailyUsageSummary {
  date: string; // YYYY-MM-DD (local)
  totalTokens: number;
  confirmedTokens: number;
  estimatedTokens: number;
  requests: number;
  retryOverheadTokens: number;
  byProvider: Array<{ providerId: string; label: string; tokens: number; requests: number }>;
}

export class UsageTracker {
  private records: UsageRecord[] = [];
  private readonly maxRecords = 2000;
  private warnedTaskIds = new Set<string>();
  private warnedDays = new Set<string>();

  public record(record: UsageRecord): void {
    this.records.push(record);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
  }

  public totalForTask(taskId: string): number {
    return this.records.filter(r => r.taskId === taskId).reduce((sum, r) => sum + r.totalTokens, 0);
  }

  public totalForProvider(providerId: string): number {
    return this.records.filter(r => r.providerId === providerId).reduce((sum, r) => sum + r.totalTokens, 0);
  }

  /** Daily totals for a local date (YYYY-MM-DD), defaults to today. */
  public dailySummary(dateKey?: string): DailyUsageSummary {
    const key = dateKey ?? localDateKey();
    const dayRecords = this.records.filter(r => localDateKey(new Date(r.at)) === key);
    const byProvider = new Map<string, { providerId: string; label: string; tokens: number; requests: number }>();
    let totalTokens = 0;
    let confirmedTokens = 0;
    let estimatedTokens = 0;
    let retryOverheadTokens = 0;
    for (const record of dayRecords) {
      totalTokens += record.totalTokens;
      if (record.confirmed) confirmedTokens += record.totalTokens;
      else estimatedTokens += record.totalTokens;
      if (record.retryOverhead) retryOverheadTokens += record.totalTokens;
      const entry = byProvider.get(record.providerId) ?? {
        providerId: record.providerId,
        label: record.providerLabel,
        tokens: 0,
        requests: 0
      };
      entry.tokens += record.totalTokens;
      entry.requests += 1;
      byProvider.set(record.providerId, entry);
    }
    return {
      date: key,
      totalTokens,
      confirmedTokens,
      estimatedTokens,
      requests: dayRecords.length,
      retryOverheadTokens,
      byProvider: [...byProvider.values()].sort((a, b) => b.tokens - a.tokens)
    };
  }

  /**
   * Checks budgets BEFORE a request would run. `expectedNext` is the
   * estimated token cost of the upcoming request. Emits a one-time warning
   * flag when crossing the configured ratio.
   */
  public checkBudgets(options: {
    taskId?: string;
    taskTokenBudget?: number;
    dailyTokenBudget?: number;
    warningRatio: number;
    expectedNext: number;
  }): BudgetCheck {
    const { taskId, taskTokenBudget = 0, dailyTokenBudget = 0, warningRatio, expectedNext } = options;
    const today = localDateKey();

    let taskUsed = 0;
    if (taskId && taskTokenBudget > 0) {
      taskUsed = this.totalForTask(taskId);
      if (taskUsed + expectedNext > taskTokenBudget) {
        return {
          verdict: {
            allowed: false,
            scope: "task",
            reason: `Task token budget reached (${taskUsed.toLocaleString()} used of ${taskTokenBudget.toLocaleString()} for this task). Raise the task budget in AI Reliability settings or start a new task to continue.`,
            used: taskUsed,
            limit: taskTokenBudget,
            ratio: taskTokenBudget > 0 ? taskUsed / taskTokenBudget : 0
          },
          warning: false,
          warningRatio
        };
      }
    }

    let dayUsed = 0;
    if (dailyTokenBudget > 0) {
      dayUsed = this.dailySummary(today).totalTokens;
      if (dayUsed + expectedNext > dailyTokenBudget) {
        return {
          verdict: {
            allowed: false,
            scope: "daily",
            reason: `Daily token budget reached (${dayUsed.toLocaleString()} used of ${dailyTokenBudget.toLocaleString()} today). The budget resets at local midnight; raise it in AI Reliability settings to continue now.`,
            used: dayUsed,
            limit: dailyTokenBudget,
            ratio: dailyTokenBudget > 0 ? dayUsed / dailyTokenBudget : 0
          },
          warning: false,
          warningRatio
        };
      }
    }

    const ratio = warningRatio;
    const taskWarnKey = taskId ? `task:${taskId}` : null;
    const dayWarnKey = `day:${today}`;
    const taskCrossed = taskTokenBudget > 0 && taskUsed / taskTokenBudget >= ratio && taskUsed > 0;
    const dayCrossed = dailyTokenBudget > 0 && dayUsed / dailyTokenBudget >= ratio && dayUsed > 0;
    if (taskCrossed && taskWarnKey && !this.warnedTaskIds.has(taskWarnKey)) {
      this.warnedTaskIds.add(taskWarnKey);
      return {
        verdict: { allowed: true, used: taskUsed, limit: taskTokenBudget, ratio: taskUsed / taskTokenBudget },
        warning: true,
        warningScope: "task",
        warningRatio
      };
    }
    if (dayCrossed && !this.warnedDays.has(dayWarnKey)) {
      this.warnedDays.add(dayWarnKey);
      return {
        verdict: { allowed: true, used: dayUsed, limit: dailyTokenBudget, ratio: dayUsed / dailyTokenBudget },
        warning: true,
        warningScope: "daily",
        warningRatio
      };
    }

    return {
      verdict: { allowed: true, used: taskId ? taskUsed : dayUsed, limit: taskTokenBudget > 0 ? taskTokenBudget : dailyTokenBudget, ratio: 0 },
      warning: false,
      warningRatio
    };
  }

  public clear(): void {
    this.records = [];
    this.warnedTaskIds.clear();
    this.warnedDays.clear();
  }

  public history(limit = 50): UsageRecord[] {
    return this.records.slice(-limit);
  }
}

export function localDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
