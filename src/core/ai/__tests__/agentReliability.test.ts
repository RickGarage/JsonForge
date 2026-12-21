/**
 * Agent-level integration (Part 11): a multi-request agent task running
 * through the central reliability layer under throttling. Verifies:
 * - same provider/model/credentials/proxy on every retry (no fallback);
 * - the mutating tool executes exactly once (no duplicate side effects);
 * - one task transaction spans the throttled + recovered rounds;
 * - read-only duplicate calls within a task execute once;
 * - distinct read-only calls in one round run and report in order;
 * - the per-task tool-call budget stops runaway tasks;
 * - context compaction preserves system messages and tool-call pairing.
 */
import { describe, expect, it } from "vitest";
import { AgentService } from "../AgentService";
import { ToolRegistry } from "../tools/ToolRegistry";
import type { ToolDefinition } from "../tools/types";
import { ReliableProviderClient } from "../reliability/ReliableProviderClient";
import { RateLimitManager } from "../reliability/RateLimitManager";
import { UsageTracker } from "../reliability/UsageTracker";
import { compactMessages, estimateContextTokens } from "../reliability/ContextCompactor";
import type { AiChatRequestMessage, AiProviderConfig, AiStreamEvent } from "../types";

const CONFIG: AiProviderConfig = {
  id: "p1",
  name: "TokenRouter",
  baseUrl: "https://api.tokenrouter.com/v1",
  model: "deepseek/deepseek-v4.1-flash-1214-free",
  apiKey: "sk-agent-test",
  proxyUrl: "socks5://127.0.0.1:20170"
};

const toolCallEvent = (calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>): AiStreamEvent => ({
  type: "tool-calls",
  calls: calls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments }))
});
const done: AiStreamEvent = { type: "done", finishReason: "stop" };

/**
 * Builds an AgentService whose transport runs through the real
 * ReliableProviderClient + RateLimitManager over a scripted raw transport.
 * `attempts` is consumed in order across model rounds AND retries.
 */
function setup(attempts: AiStreamEvent[][]) {
  const registry = new ToolRegistry();
  const executions: Array<{ name: string; args: Record<string, unknown> }> = [];
  const record = (name: string): ToolDefinition["handler"] => async args => {
    executions.push({ name, args: args as Record<string, unknown> });
    return { ok: true, data: { executed: name } };
  };
  registry.register({
    name: "create_score_hud",
    description: "Creates the score HUD for the project (mutating).",
    inputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
    mutating: true,
    handler: record("create_score_hud")
  });
  registry.register({
    name: "get_project_summary",
    description: "Returns a summary of the current project (read-only).",
    inputSchema: { type: "object", properties: { topic: { type: "string" } } },
    mutating: false,
    handler: record("get_project_summary")
  });
  registry.register({
    name: "list_elements",
    description: "Lists project elements (read-only).",
    inputSchema: { type: "object", properties: { kind: { type: "string" } } },
    mutating: false,
    handler: record("list_elements")
  });

  const rawConfigs: AiProviderConfig[] = [];
  let index = 0;
  const raw = async function* (config: AiProviderConfig) {
    rawConfigs.push({ ...config });
    const script = attempts[Math.min(index, attempts.length - 1)];
    index += 1;
    for (const event of script) yield event;
  };

  const manager = new RateLimitManager({ concurrencyMode: "manual", manualMaxConcurrent: 4, globalMaxConcurrent: 8, queueTimeoutMs: 5000 });
  const usage = new UsageTracker();
  const client = new ReliableProviderClient({
    manager,
    usage,
    getSettings: () => ({ maxAttempts: 3, retryBaseDelayMs: 10, retryMaxDelayMs: 50, deferAfterMs: 60_000 }),
    sleep: async () => undefined,
    rng: () => 0.5
  });
  const taskStarts: string[] = [];
  const taskEnds: string[] = [];
  const agent = new AgentService({
    registry,
    transport: (_providerId, request, signal, context) =>
      client.streamChatCompletion(CONFIG, request, raw, {
        signal,
        context: { priority: context?.priority ?? 1, taskId: context?.taskId }
      }),
    onTaskStart: runId => taskStarts.push(runId),
    onTaskEnd: runId => taskEnds.push(runId)
  });
  agent.setProvider("p1");
  return { agent, executions, rawConfigs, taskStarts, taskEnds, manager };
}

describe("Score HUD task under throttling (agent + reliability layer)", () => {
  it("recovers from a 429, executes the mutation once, keeps one transaction, never changes destination", async () => {
    const { agent, executions, rawConfigs, taskStarts, taskEnds, manager } = setup([
      // Attempt 1: provider throttles before streaming anything.
      [{ type: "error", status: 429, message: "Rate limited (HTTP 429).", retryAfterMs: 5, safeToReplay: true }],
      // Attempt 2 (same transport generator): model asks for the HUD tool.
      [toolCallEvent([{ id: "c1", name: "create_score_hud", arguments: { label: "Score" } }]), done],
      // Round 2: final answer.
      [{ type: "text-delta", delta: "Score HUD created." }, done]
    ]);

    await agent.send("Create a score HUD in the top-right corner");

    // Exactly one mutation despite the throttled first attempt.
    expect(executions).toEqual([{ name: "create_score_hud", args: { label: "Score" } }]);
    // Task completed cleanly with the model's final text.
    const snapshot = agent.getSnapshot();
    expect(snapshot.error).toBeNull();
    const messages = snapshot.session?.messages ?? [];
    expect(messages.some(m => m.kind === "assistant" && m.content === "Score HUD created.")).toBe(true);
    // One transaction for the whole user request (one Undo per task).
    expect(taskStarts).toHaveLength(1);
    expect(taskEnds).toEqual(taskStarts);
    // NO fallback: every attempt used the identical configured destination.
    expect(rawConfigs.length).toBeGreaterThanOrEqual(2);
    for (const cfg of rawConfigs) {
      expect(cfg.baseUrl).toBe(CONFIG.baseUrl);
      expect(cfg.model).toBe(CONFIG.model);
      expect(cfg.apiKey).toBe(CONFIG.apiKey);
      expect(cfg.proxyUrl).toBe(CONFIG.proxyUrl);
      expect(cfg.id).toBe(CONFIG.id);
    }
    // The throttle was observed centrally.
    const account = manager.stats().accounts[0];
    expect(account.throttledCount).toBe(1);
    expect(account.retryCount).toBe(1);
    manager.dispose();
  });
});

describe("tool-call optimisation", () => {
  it("executes an identical read-only call once per task and reuses its result", async () => {
    const { agent, executions, manager } = setup([
      [
        toolCallEvent([
          { id: "a1", name: "get_project_summary", arguments: { topic: "hud" } },
          { id: "a2", name: "get_project_summary", arguments: { topic: "hud" } }
        ]),
        done
      ],
      [{ type: "text-delta", delta: "done" }, done]
    ]);
    await agent.send("Summarize the HUD situation");
    expect(executions).toHaveLength(1);
    const toolResults = (agent.getSnapshot().session?.messages ?? []).filter(m => m.role === "tool");
    expect(toolResults).toHaveLength(2);
    expect(toolResults.map(m => m.toolCallId)).toEqual(["a1", "a2"]);
    manager.dispose();
  });

  it("runs distinct read-only calls and reports results in call order", async () => {
    const { agent, executions, manager } = setup([
      [
        toolCallEvent([
          { id: "b1", name: "list_elements", arguments: { kind: "label" } },
          { id: "b2", name: "get_project_summary", arguments: { topic: "bindings" } }
        ]),
        done
      ],
      [{ type: "text-delta", delta: "done" }, done]
    ]);
    await agent.send("Inspect labels and bindings");
    expect(executions.map(e => e.name)).toEqual(["list_elements", "get_project_summary"]);
    const toolResults = (agent.getSnapshot().session?.messages ?? []).filter(m => m.role === "tool");
    expect(toolResults.map(m => m.toolCallId)).toEqual(["b1", "b2"]);
    manager.dispose();
  });

  it("stops at the per-task tool-call budget with a clear error", async () => {
    const { agent, executions, manager } = setup([
      [toolCallEvent([{ id: "t1", name: "list_elements", arguments: { kind: "a" } }]), done],
      [toolCallEvent([{ id: "t2", name: "list_elements", arguments: { kind: "b" } }]), done],
      [toolCallEvent([{ id: "t3", name: "list_elements", arguments: { kind: "c" } }]), done],
      [{ type: "text-delta", delta: "never reached" }, done]
    ]);
    agent.setSettings({ maxToolCallsPerTask: 2 });
    await agent.send("Keep listing things");
    expect(executions).toHaveLength(2);
    expect(agent.getSnapshot().error).toContain("tool-call budget");
    manager.dispose();
  });
});

describe("context compaction", () => {
  function history(pairCount: number): AiChatRequestMessage[] {
    const messages: AiChatRequestMessage[] = [
      { role: "system", content: "You are JsonForge. " + "instruction ".repeat(30) },
      { role: "user", content: "Build a shop UI with ten items and a buy button." }
    ];
    for (let i = 0; i < pairCount; i++) {
      messages.push({
        role: "assistant",
        content: null,
        toolCalls: [{ id: `call_${i}`, name: "create_element", arguments: { name: `el_${i}`, padding: "x".repeat(400) } }]
      });
      messages.push({
        role: "tool",
        content: JSON.stringify({ ok: true, result: { element: `el_${i}`, detail: "y".repeat(600) } }),
        toolCallId: `call_${i}`
      });
      messages.push({ role: "assistant", content: `Created element ${i}. ` + "detail ".repeat(60) });
    }
    messages.push({ role: "user", content: "Now add prices to every item." });
    return messages;
  }

  function assertPairing(messages: AiChatRequestMessage[]): void {
    let pending: string[] = [];
    for (const message of messages) {
      if (message.role === "assistant" && message.toolCalls?.length) {
        expect(pending).toEqual([]); // previous calls must have been answered
        pending = message.toolCalls.map(c => c.id);
      } else if (message.role === "tool") {
        expect(pending).toContain(message.toolCallId);
        pending = pending.filter(id => id !== message.toolCallId);
      }
    }
    expect(pending).toEqual([]);
  }

  it("leaves short histories untouched", () => {
    const messages = history(1);
    const result = compactMessages(messages, { compactAtTokens: 90_000 });
    expect(result.compacted).toBe(false);
    expect(result.messages).toBe(messages);
  });

  it("compacts long histories: system + recent work preserved, pairing intact, tokens reduced", () => {
    const messages = history(40);
    const before = estimateContextTokens(messages).totalTokens;
    const result = compactMessages(messages, { compactAtTokens: 4000 });
    expect(result.compacted).toBe(true);
    expect(result.afterTokens).toBeLessThan(before);
    // System instructions preserved verbatim at the head.
    expect(result.messages[0].role).toBe("system");
    expect(result.messages[0].content).toContain("You are JsonForge");
    // A digest note explains the compaction.
    expect(result.messages.some(m => typeof m.content === "string" && m.content.includes("Context compacted"))).toBe(true);
    // The most recent user request survives.
    const last = result.messages[result.messages.length - 1];
    expect(last.role).toBe("user");
    expect(last.content).toContain("Now add prices");
    assertPairing(result.messages);
  });

  it("does nothing when compaction is disabled", () => {
    const messages = history(40);
    const result = compactMessages(messages, { compactAtTokens: 10, enabled: false });
    expect(result.compacted).toBe(false);
  });
});
