/**
 * Orchestrates an agent run: prompt -> streamed response -> tool calls ->
 * tool results -> repeat until the model stops or a limit is hit.
 *
 * The service is transport-agnostic (`AgentTransport` injects the streaming
 * source) so the same loop is used in the app - via the credential bridge,
 * which keeps API keys in the Electron main process - and in tests, with a
 * scripted fake model.
 */
import { nanoid } from "nanoid";
import { AgentSession, SessionStore } from "./SessionStore";
import { buildSystemPrompt } from "./PromptBuilder";
import { compactMessages, compactToolResultText, estimateContextTokens } from "./reliability/ContextCompactor";
import type { ProviderErrorCategory } from "./types";
import { ToolRegistry } from "./tools/ToolRegistry";
import { ToolDefinition, ToolResult } from "./tools/types";
import {
  AiChatRequest,
  AiChatRequestMessage,
  AiMessage,
  AiStreamEvent,
  AiToolCall,
  describeAiError
} from "./types";

export interface AgentRunContext {
  /** 1 agent task, 2 tool-result continuation, 3 user retry. */
  priority: 1 | 2 | 3;
  taskId: string;
}

export type AgentTransport = (
  providerId: string,
  request: AiChatRequest,
  signal?: AbortSignal,
  context?: AgentRunContext
) => AsyncIterable<AiStreamEvent>;

export type AgentStatus = "idle" | "running" | "cancelling";

export interface AgentToolActivity {
  id: string;
  name: string;
  args: unknown;
  /** One-line preview of the arguments for the UI. */
  argsSummary?: string;
  status: "running" | "ok" | "error" | "awaiting-approval" | "denied";
  summary?: string;
  error?: string;
}

export interface AgentPendingApproval {
  id: string;
  name: string;
  args: unknown;
  /** True when the tool destroys data rather than only editing it. */
  destructive: boolean;
  /** Tool description, shown in the approval prompt to explain what it does. */
  description: string;
  /** One-line summary of what the call would affect (element ids/names, etc.). */
  targetSummary?: string;
}

export type ApprovalPolicy =
  /** Only tools flagged `destructive` (e.g. delete_element) wait for approval. Default. */
  | "destructive"
  /** Every mutating tool waits for approval. */
  | "all-mutations"
  /** No approval prompts; destructive tools run immediately. Explicit opt-in only. */
  | "never";

export interface AgentSettings {
  maxIterations: number;
  /**
   * Which tool calls wait for explicit user approval.
   * - `"destructive"` (default): only destructive tools pause for approval.
   * - `"all-mutations"`: every tool that changes project state pauses.
   * - `"never"`: nothing pauses - only for users who explicitly opt out.
   */
  approvalPolicy: ApprovalPolicy;
  /**
   * Legacy flag kept for compatibility: setting it to `true` selects
   * `"all-mutations"`, `false` selects `"destructive"` (never silently
   * disables approval for destructive tools).
   */
  requireConfirmation?: boolean;
  /** History entries sent to the model, beyond the system prompt. */
  historyLimit: number;
  temperature?: number;
  maxTokens?: number;

  /** Deterministic history compaction once estimates pass the threshold. */
  contextCompactionEnabled?: boolean;
  contextCompactAtTokens?: number;
  /** Hard cap on tool executions per task (duplicates of read-only calls excluded). */
  maxToolCallsPerTask?: number;
  /** Max chars of a tool result fed back to the model. */
  maxToolResultChars?: number;
}

export interface AgentSnapshot {
  status: AgentStatus;
  session: AgentSession | null;
  sessions: AgentSession[];
  streamingText: string;
  iteration: number;
  maxIterations: number;
  activities: AgentToolActivity[];
  error: string | null;
  pendingApproval: AgentPendingApproval | null;
  providerId: string | null;
  /** Non-streaming status line shown in the panel header. */
  statusLine: string | null;
  /** Estimated tokens of the most recent request context. */
  contextTokens: number;
  /** Machine category of the last failure, for retry UI. */
  errorCategory: ProviderErrorCategory | null;
}

const DEFAULT_SETTINGS: AgentSettings = {
  maxIterations: 24,
  approvalPolicy: "destructive",
  historyLimit: 60,
  temperature: 0.2,
  maxTokens: 4096,
  contextCompactionEnabled: true,
  contextCompactAtTokens: 90_000,
  maxToolCallsPerTask: 200,
  maxToolResultChars: 12_000
};

/** Absolute ceiling for one run, regardless of iterations. */
const RUN_TIME_LIMIT_MS = 6 * 60 * 1000;

/**
 * Lifecycle events of one agent task, reported to the host app (used for
 * notifications). "started" fires when the first tool call runs, "completed"
 * when the model gives its final answer after tool work, "failed" on
 * provider/timeout/iteration errors, "approval-requested" when a tool call
 * pauses for confirmation and "milestone" after a notable tool (exports).
 */
export type AgentLifecycleEvent =
  | { type: "started"; runId: string; sessionId: string; label: string }
  | { type: "completed"; runId: string; sessionId: string; label: string; toolCount: number }
  | { type: "failed"; runId: string; sessionId: string; label: string; message: string }
  | { type: "approval-requested"; runId: string; sessionId: string; name: string; destructive: boolean }
  | { type: "milestone"; runId: string; sessionId: string; name: string; summary?: string };

/** Tools whose success is worth a milestone notification. */
const MILESTONE_TOOLS = new Set([
  "export_project_to_file",
  "save_project",
  "install_addon_to_world",
  "build_addon_to_file"
]);

export interface AgentServiceDeps {
  transport: AgentTransport;
  registry: ToolRegistry;
  /** Host notifications for task lifecycle events (optional). */
  onEvent?(event: AgentLifecycleEvent): void;
  /** Called before the first tool call of a task and after the task ends. */
  onTaskStart?(runId: string, label: string): void;
  onTaskEnd?(runId: string): void;
  /**
   * Optional resolver that turns a tool call's arguments into a human-readable
   * description of the affected objects (e.g. element names instead of ids)
   * for the approval prompt.
   */
  describeTarget?(name: string, args: Record<string, unknown>): string | undefined;
}

export class AgentService {
  private readonly sessions = new SessionStore();
  private readonly transport: AgentTransport;
  private readonly registry: ToolRegistry;
  private readonly deps: AgentServiceDeps;
  private readonly listeners = new Set<(snap: AgentSnapshot) => void>();

  private settings: AgentSettings = { ...DEFAULT_SETTINGS };
  private status: AgentStatus = "idle";
  private streamingText = "";
  private iteration = 0;
  private activities: AgentToolActivity[] = [];
  private error: string | null = null;
  private statusLine: string | null = null;
  private providerId: string | null = null;
  private runAbort: AbortController | null = null;
  private lastUserText: string | null = null;
  private pendingApproval: AgentPendingApproval | null = null;
  private approvalResolver: ((approved: boolean) => void) | null = null;
  private contextTokens = 0;
  private errorCategory: ProviderErrorCategory | null = null;
  private readOnlyResultCache = new Map<string, ToolResult>();
  private runPriority: 1 | 2 | 3 = 1;
  private toolSummaryOverride:
    | ((name: string, args: Record<string, unknown>, result: ToolResult) => string | undefined)
    | null = null;

  public constructor(deps: AgentServiceDeps) {
    this.deps = deps;
    this.transport = deps.transport;
    this.registry = deps.registry;
  }

  // ---------------------------------------------------------------- settings / state

  public setSettings(patch: Partial<AgentSettings>): void {
    const next: AgentSettings = { ...this.settings, ...patch };
    // Legacy `requireConfirmation` maps onto the policy; it can never turn the
    // default destructive approval off.
    if (patch.approvalPolicy === undefined && patch.requireConfirmation !== undefined) {
      next.approvalPolicy = patch.requireConfirmation ? "all-mutations" : "destructive";
    }
    delete next.requireConfirmation;
    this.settings = next;
    this.emit();
  }

  public getSettings(): AgentSettings {
    return { ...this.settings };
  }

  public setProvider(providerId: string | null): void {
    this.providerId = providerId;
    this.emit();
  }

  public getProviderId(): string | null {
    return this.providerId;
  }

  public setToolSummarizer(
    fn: (name: string, args: Record<string, unknown>, result: ToolResult) => string | undefined
  ): void {
    this.toolSummaryOverride = fn;
  }

  public subscribe(listener: (snap: AgentSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public getSnapshot(): AgentSnapshot {
    return {
      status: this.status,
      session: this.sessions.active(),
      sessions: this.sessions.list(),
      streamingText: this.streamingText,
      iteration: this.iteration,
      maxIterations: this.settings.maxIterations,
      activities: this.activities,
      error: this.error,
      pendingApproval: this.pendingApproval,
      providerId: this.providerId,
      statusLine: this.statusLine,
      contextTokens: this.contextTokens,
      errorCategory: this.errorCategory
    };
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  // ---------------------------------------------------------------- conversation control

  public newConversation(): AgentSession {
    this.cancel();
    const session = this.sessions.create();
    this.resetRunState();
    this.emit();
    return session;
  }

  public clearConversation(): void {
    if (this.status !== "idle") this.cancel();
    const active = this.sessions.active();
    if (active) this.sessions.clearMessages(active.id);
    this.resetRunState();
    this.emit();
  }

  public selectConversation(id: string): void {
    if (this.status !== "idle") this.cancel();
    this.sessions.setActive(id);
    this.resetRunState();
    this.emit();
  }

  private resetRunState(): void {
    this.streamingText = "";
    this.iteration = 0;
    this.activities = [];
    this.error = null;
    this.statusLine = null;
    this.pendingApproval = null;
    this.approvalResolver = null;
    this.errorCategory = null;
    this.readOnlyResultCache = new Map();
  }

  public cancel(): void {
    if (this.status === "idle") return;
    this.status = "cancelling";
    this.statusLine = "Stopping...";
    this.runAbort?.abort();
    if (this.approvalResolver) {
      const resolver = this.approvalResolver;
      this.approvalResolver = null;
      this.pendingApproval = null;
      resolver(false);
    }
    this.emit();
  }

  public resolveApproval(approved: boolean): void {
    const resolver = this.approvalResolver;
    this.approvalResolver = null;
    this.pendingApproval = null;
    this.emit();
    resolver?.(approved);
  }

  // ---------------------------------------------------------------- sending

  /** Sends a user message and runs the agent loop until it settles. */
  public async send(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.status !== "idle") throw new Error("The agent is already running. Stop it first.");
    if (!this.providerId) {
      this.error = "No AI provider is configured. Open AI settings and add an OpenAI-compatible provider.";
      this.emit();
      return;
    }

    let session = this.sessions.active();
    if (!session) session = this.sessions.create();

    this.error = null;
    this.errorCategory = null;
    this.activities = [];
    this.streamingText = "";
    this.iteration = 0;
    this.lastUserText = trimmed;
    this.runPriority = 1;

    this.sessions.appendMessage(session.id, { role: "user", content: trimmed, kind: "user" });
    await this.runLoop(session, this.newRunId(), trimmed);
  }

  /** Retries the last user request after a failure or a stop. */
  public async retry(): Promise<void> {
    if (this.status !== "idle") return;
    this.runPriority = 3;
    const session = this.sessions.active();
    if (!session || !this.lastUserText) return;
    const last = session.messages[session.messages.length - 1];
    if (last && last.role === "user") {
      this.error = null;
      await this.runLoop(session, this.newRunId(), this.lastUserText);
      return;
    }
    await this.send(this.lastUserText);
  }

  /** A stable id for one user request; shared by every tool call of the task. */
  private newRunId(): string {
    return `run_${nanoid(10)}`;
  }

  public canRetry(): boolean {
    return this.status === "idle" && Boolean(this.lastUserText);
  }

  // ---------------------------------------------------------------- loop

  private async runLoop(session: AgentSession, runId: string, userText: string): Promise<void> {
    // Read-only dedup is scoped to ONE task: a fresh request must execute
    // its tools again (imports/app state may have changed between tasks).
    this.readOnlyResultCache = new Map();
    const abort = new AbortController();
    this.runAbort = abort;
    this.status = "running";
    this.statusLine = "Thinking...";
    this.error = null;
    this.emit();

    const startedAt = Date.now();
    const providerId = this.providerId!;
    const taskLabel = taskLabelFor(userText);
    let taskStarted = false;
    let toolCount = 0;
    const ensureTaskStarted = (): void => {
      if (taskStarted) return;
      taskStarted = true;
      this.deps.onTaskStart?.(runId, taskLabel);
      this.deps.onEvent?.({ type: "started", runId, sessionId: session.id, label: taskLabel });
    };

    try {
      for (let step = 1; step <= this.settings.maxIterations; step++) {
        if (abort.signal.aborted) break;
        if (Date.now() - startedAt > RUN_TIME_LIMIT_MS) {
          this.error = "The agent stopped because the task exceeded the time limit. Use Retry or split the request into smaller steps.";
          if (taskStarted) {
            this.deps.onEvent?.({ type: "failed", runId, sessionId: session.id, label: taskLabel, message: this.error });
          }
          break;
        }
        this.iteration = step;
        this.statusLine = step === 1 ? "Thinking..." : `Planning next step (${step}/${this.settings.maxIterations})...`;
        this.streamingText = "";
        this.emit();

        const assistant: AiMessage = { role: "assistant", content: "", kind: "assistant" };
        this.sessions.appendMessage(session.id, assistant);
        const assistantIndex = this.sessions.get(session.id)!.messages.length - 1;

        const request: AiChatRequest = {
          messages: this.buildRequestMessages(session),
          tools: this.registry.toAiTools(),
          temperature: this.settings.temperature,
          maxTokens: this.settings.maxTokens
        };

        let streamedText = "";
        let toolCalls: AiToolCall[] = [];
        let failed: string | null = null;
        let failedCategory: ProviderErrorCategory | null = null;
        let cancelled = false;

        for await (const event of this.transport(providerId, request, abort.signal, {
          priority: step === 1 ? this.runPriority : 2,
          taskId: runId
        })) {
          if (abort.signal.aborted) {
            cancelled = true;
            break;
          }
          switch (event.type) {
            case "text-delta": {
              // Content after an earlier attempt's error means the automatic
              // retry recovered - the failure no longer counts.
              failed = null;
              failedCategory = null;
              streamedText += event.delta;
              this.streamingText = streamedText;
              const messages = this.sessions.get(session.id)!.messages;
              messages[assistantIndex] = { ...messages[assistantIndex], content: streamedText };
              this.emit();
              break;
            }
            case "tool-calls":
              failed = null;
              failedCategory = null;
              toolCalls = [...toolCalls, ...event.calls];
              break;
            case "status":
              this.statusLine = event.message;
              this.emit();
              break;
            case "retry-status":
              this.statusLine = event.message;
              this.emit();
              break;
            case "meta":
            case "usage":
              // Handled by the reliability layer inside the transport.
              break;
            case "error":
              failed = event.message;
              failedCategory = event.category ?? null;
              break;
            case "done":
              // Only a done that follows streamed content clears a failure;
              // a bare done after an error keeps the error visible.
              if (streamedText || toolCalls.length > 0) {
                failed = null;
                failedCategory = null;
              }
              break;
          }
        }

        // Commit the assistant message (text and/or tool calls).
        {
          const messages = this.sessions.get(session.id)!.messages;
          messages[assistantIndex] = {
            ...messages[assistantIndex],
            content: streamedText.length > 0 ? streamedText : toolCalls.length > 0 ? null : (messages[assistantIndex].content ?? ""),
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined
          };
        }
        this.streamingText = "";

        if (cancelled || abort.signal.aborted) {
          // Keep whatever text arrived, note the stop, and leave the loop.
          this.status = "idle";
          this.statusLine = "Stopped by user";
          this.emit();
          return;
        }

        if (failed) {
          this.deps.onEvent?.({ type: "failed", runId, sessionId: session.id, label: taskLabel, message: failed });
          this.error = failed;
          this.errorCategory = failedCategory;
          // A message that carries nothing is not worth keeping in history.
          const messages = this.sessions.get(session.id)!.messages;
          const last = messages[assistantIndex];
          if (last && !last.content && !last.toolCalls) messages.splice(assistantIndex, 1);
          break;
        }

        if (toolCalls.length === 0) {
          // Final answer.
          if (taskStarted) {
            this.deps.onEvent?.({ type: "completed", runId, sessionId: session.id, label: taskLabel, toolCount });
          }
          this.status = "idle";
          this.statusLine = null;
          this.emit();
          return;
        }

        // Run the requested tools. Consecutive read-only calls are safe to
        // run in parallel (bounded by the provider-agnostic cap below);
        // mutating/destructive calls always run sequentially in order.
        ensureTaskStarted();
        const toolBudget = this.settings.maxToolCallsPerTask ?? 200;
        const appendResult = (call: AiToolCall, result: ToolResult): void => {
          toolCount += 1;
          if (result.ok && MILESTONE_TOOLS.has(call.name)) {
            this.deps.onEvent?.({
              type: "milestone",
              runId,
              sessionId: session.id,
              name: call.name,
              summary: this.toolSummaryOverride?.(call.name, call.arguments as Record<string, unknown>, result)
            });
          }
          const payload = JSON.stringify(result.ok ? { ok: true, result: result.data } : { ok: false, error: result.error });
          this.sessions.appendMessage(session.id, {
            role: "tool",
            content: compactToolResultText(payload, this.settings.maxToolResultChars ?? 12_000),
            toolCallId: call.id,
            name: call.name,
            kind: "tool-result"
          });
        };
        const isParallelSafe = (call: AiToolCall): boolean => {
          const definition = this.registry.get(call.name);
          return Boolean(definition && !definition.mutating && !definition.destructive && !this.needsApproval(definition));
        };
        let cursor = 0;
        while (cursor < toolCalls.length) {
          if (abort.signal.aborted) break;
          if (toolCount >= toolBudget) {
            this.error = `Stopped: this task reached the tool-call budget (${toolBudget}). Ask me to continue with the remaining work, or raise the limit in AI Reliability settings.`;
            break;
          }
          if (isParallelSafe(toolCalls[cursor])) {
            const batch: AiToolCall[] = [];
            while (cursor < toolCalls.length && isParallelSafe(toolCalls[cursor]) && batch.length < 8 && toolCount + batch.length < toolBudget) {
              batch.push(toolCalls[cursor]);
              cursor += 1;
            }
            // Partition identical read-only calls: the dedup cache only
            // fills AFTER execution, so without this both copies would run.
            const seenKeys = new Map<string, AiToolCall>();
            const unique: AiToolCall[] = [];
            const duplicates: AiToolCall[] = [];
            for (const call of batch) {
              const key = `${call.name}:${stableStringify(call.arguments)}`;
              if (seenKeys.has(key) || this.readOnlyResultCache.has(key)) {
                duplicates.push(call);
              } else {
                seenKeys.set(key, call);
                unique.push(call);
              }
            }
            const uniqueResults = await Promise.all(unique.map(call => this.executeToolCall(call, runId, taskLabel, abort.signal)));
            const byId = new Map(unique.map((call, i) => [call.id, uniqueResults[i]]));
            for (const call of duplicates) {
              const key = `${call.name}:${stableStringify(call.arguments)}`;
              const cached = this.readOnlyResultCache.get(key);
              if (cached) byId.set(call.id, cached);
            }
            batch.forEach(call => {
              const result = byId.get(call.id);
              if (result) appendResult(call, result);
            });
          } else {
            const call = toolCalls[cursor];
            cursor += 1;
            const result = await this.executeToolCall(call, runId, taskLabel, abort.signal);
            appendResult(call, result);
          }
        }
        if (this.error && toolCount >= toolBudget) {
          // Budget hit: end the task with the explanatory error above.
          this.status = "idle";
          this.statusLine = null;
          this.emit();
          return;
        }
        if (abort.signal.aborted) {
          this.status = "idle";
          this.statusLine = "Stopped by user";
          this.emit();
          return;
        }
      }

      if (!this.error) {
        this.error = `Stopped after ${this.settings.maxIterations} steps without a final answer. Send "continue" or ask for the remaining work.`;
        if (taskStarted) {
          this.deps.onEvent?.({ type: "failed", runId, sessionId: session.id, label: taskLabel, message: this.error });
        }
      }
      this.status = "idle";
      this.statusLine = null;
      this.emit();
    } catch (error) {
      this.error = describeAiError(error);
      this.status = "idle";
      this.statusLine = null;
      this.emit();
    } finally {
      if (taskStarted) this.deps.onTaskEnd?.(runId);
      if (this.runAbort === abort) this.runAbort = null;
      if (this.status !== "idle") this.status = "idle";
    }
  }

  /**
   * Decides whether a tool call needs explicit approval under the current
   * policy. Destructive tools always need it unless the user explicitly set
   * `approvalPolicy: "never"`.
   */
  public needsApproval(definition: ToolDefinition | undefined): boolean {
    if (!definition) return false;
    switch (this.settings.approvalPolicy) {
      case "never":
        return false;
      case "all-mutations":
        return Boolean(definition.mutating || definition.destructive);
      case "destructive":
      default:
        return Boolean(definition.destructive);
    }
  }

  private async executeToolCall(
    call: AiToolCall,
    runId: string,
    taskLabel: string,
    signal: AbortSignal
  ): Promise<ToolResult> {
    const definition = this.registry.get(call.name);
    const activity: AgentToolActivity = {
      id: call.id,
      name: call.name || "(unnamed tool)",
      args: call.arguments,
      argsSummary: summarizeArguments(call.arguments),
      status: "running"
    };
    this.activities = [...this.activities, activity];
    this.statusLine = `Running ${call.name}...`;
    this.emit();

    const definition0 = definition;
    const dedupKey =
      definition0 && !definition0.mutating && !definition0.destructive
        ? `${call.name}:${stableStringify(call.arguments)}`
        : null;
    if (dedupKey) {
      const cached = this.readOnlyResultCache.get(dedupKey);
      if (cached) {
        const activity2: AgentToolActivity = {
          id: call.id,
          name: call.name || "(unnamed tool)",
          args: call.arguments,
          argsSummary: summarizeArguments(call.arguments),
          status: "ok",
          summary: "Reused identical result from earlier in this task (no duplicate execution)."
        };
        this.activities = [...this.activities, activity2];
        this.emit();
        return cached;
      }
    }

    const patch = (changes: Partial<AgentToolActivity>): void => {
      this.activities = this.activities.map(item => (item.id === activity.id ? { ...item, ...changes } : item));
      this.emit();
    };

    if (!definition) {
      const result: ToolResult = {
        ok: false,
        error: `Unknown tool "${call.name}".`
      };
      patch({ status: "error", error: result.error });
      return result;
    }

    if (this.needsApproval(definition)) {
      const argsRecord =
        call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
          ? (call.arguments as Record<string, unknown>)
          : {};
      const targetSummary = this.describeTarget(call.name, argsRecord) ?? activity.argsSummary ?? "";
      this.deps.onEvent?.({
        type: "approval-requested",
        runId,
        sessionId: this.sessions.active()?.id ?? "",
        name: call.name,
        destructive: Boolean(definition.destructive)
      });
      const approved = await this.requestApproval(call, definition, targetSummary);
      if (!approved) {
        const result: ToolResult = { ok: false, error: "The user declined this operation." };
        patch({ status: "denied", error: result.error });
        return result;
      }
      if (signal.aborted) {
        const result: ToolResult = { ok: false, error: "Request cancelled." };
        patch({ status: "error", error: result.error });
        return result;
      }
    }

    const result = await this.registry.execute(
      call.name,
      call.arguments,
      { runId, taskLabel, signal },
      call.parseError
    );
    if (dedupKey && result.ok) {
      this.readOnlyResultCache.set(dedupKey, result);
    }
    patch({
      status: result.ok ? "ok" : "error",
      summary: this.summarizeResult(call.name, call.arguments, result),
      error: result.ok ? undefined : result.error
    });
    this.statusLine = result.ok ? `Ran ${call.name}` : `${call.name} failed`;
    this.emit();
    return result;
  }

  /** Human-readable summary of what an approval-gated call would touch. */
  private describeTarget(name: string, args: Record<string, unknown>): string | undefined {
    try {
      const described = this.deps.describeTarget?.(name, args);
      if (described) return described;
    } catch {
      /* fall back to the generic args summary */
    }
    const ids = Array.isArray(args["elementIds"]) ? args["elementIds"] : Array.isArray(args["elementId"]) ? [args["elementId"]] : null;
    if (ids && ids.length > 0) {
      const list = ids.map(id => String(id).slice(0, 12)).join(", ");
      return ids.length === 1 ? `element ${list}` : `${ids.length} elements: ${list}`;
    }
    return undefined;
  }

  private requestApproval(
    call: AiToolCall,
    definition: ToolDefinition,
    argsSummary: string
  ): Promise<boolean> {
    this.pendingApproval = {
      id: call.id,
      name: call.name,
      args: call.arguments,
      destructive: Boolean(definition.destructive),
      description: definition.description,
      targetSummary: argsSummary || undefined
    };
    this.activities = this.activities.map(item =>
      item.id === call.id ? { ...item, status: "awaiting-approval" } : item
    );
    this.statusLine = `Waiting for approval: ${call.name}`;
    this.emit();
    return new Promise<boolean>(resolve => {
      this.approvalResolver = resolve;
    });
  }

  private summarizeResult(name: string, args: unknown, result: ToolResult): string | undefined {
    if (!result.ok) return undefined;
    const argsRecord = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    const custom = this.toolSummaryOverride?.(name, argsRecord, result);
    if (custom) return custom;
    const data = result.data;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      if (typeof record["name"] === "string" && typeof record["id"] === "string") {
        return `${record["name"]} (${String(record["id"]).slice(0, 6)}…)`;
      }
      const keys = Object.keys(record).slice(0, 3);
      if (keys.length > 0) return keys.map(key => `${key}: ${compact(record[key])}`).join(", ");
    }
    if (Array.isArray(data)) return `${data.length} item${data.length === 1 ? "" : "s"}`;
    return undefined;
  }

  private buildRequestMessages(session: AgentSession): AiChatRequestMessage[] {
    const messages: AiChatRequestMessage[] = [{ role: "system", content: buildSystemPrompt() }];
    const history = session.messages.slice(-this.settings.historyLimit);
    for (const message of history) {
      if (message.role === "tool") {
        messages.push({
          role: "tool",
          content: typeof message.content === "string" ? message.content : "",
          toolCallId: message.toolCallId
        });
      } else if (message.role === "assistant") {
        messages.push({
          role: "assistant",
          content: message.content ?? null,
          toolCalls: message.toolCalls?.map(call => ({ id: call.id, name: call.name, arguments: call.arguments }))
        });
      } else if (message.role === "user") {
        messages.push({ role: "user", content: message.content ?? "" });
      }
    }
    const compacted = compactMessages(messages, {
      enabled: this.settings.contextCompactionEnabled ?? true,
      compactAtTokens: this.settings.contextCompactAtTokens ?? 90_000
    });
    this.contextTokens = estimateContextTokens(compacted.messages, this.registry.toAiTools()).totalTokens;
    return compacted.messages;
  }

  public static newId(): string {
    return nanoid(8);
  }
}

/** Deterministic JSON for dedup keys (object keys sorted recursively). */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(record[k])}`).join(",")}}`;
}

/** Short "key=value" preview of tool arguments, shared with the UI. */
export function summarizeArguments(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (parts.length >= 3) break;
    if (key === "properties" || key === "updates") {
      const count = value && typeof value === "object" ? Object.keys(value).length : 0;
      parts.push(`${key}(${count})`);
      continue;
    }
    if (Array.isArray(value)) {
      parts.push(`${key}[${value.length}]`);
      continue;
    }
    if (value !== null && typeof value === "object") {
      parts.push(`${key}{…}`);
      continue;
    }
    const text = String(value);
    parts.push(`${key}=${text.length > 24 ? text.slice(0, 23) + "…" : text}`);
  }
  return parts.join(" ");
}

/** Short label for the Undo entry of an agent task. */
function taskLabelFor(userText: string): string {
  const clean = userText.replace(/\s+/g, " ").trim();
  if (!clean) return "AI task";
  const clipped = clean.length > 48 ? clean.slice(0, 47).trimEnd() + "…" : clean;
  return `AI: ${clipped}`;
}

function compact(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (Array.isArray(value)) return `[${value.slice(0, 4).map(v => String(v)).join(", ")}${value.length > 4 ? ", …" : ""}]`;
  if (typeof value === "object") return "{…}";
  const text = String(value);
  return text.length > 28 ? text.slice(0, 27) + "…" : text;
}
