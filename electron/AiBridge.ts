/**
 * IPC bridge for the AI agent.
 *
 * Credentials never cross into the renderer: the renderer asks for provider
 * metadata (with `hasApiKey`), saves providers, and starts chat runs by id.
 * Streamed events flow back on `ai:event`; a run can be cancelled with
 * `ai:cancel`. Nothing here logs an API key or sends one to the renderer.
 */
import { BrowserWindow, ipcMain, WebContents } from "electron";
import { AiProviderStore } from "./ai/AiProviderStore";
import { ProviderSessionPool } from "./ai/ProviderSessions";
import { streamChatCompletion, testProviderConnection } from "../src/core/ai/AiProviderClient";
import { ReliabilityRuntime } from "../src/core/ai/reliability/ReliabilityRuntime";
import type { ReliabilityEvent, RawChatFn, RunContext } from "../src/core/ai/reliability/ReliableProviderClient";
import { classifyProviderError } from "../src/core/ai/reliability/RetryManager";
import { withCatalogPricing } from "../src/core/ai/providers/TokenRouter";
import type { ReliabilitySettings } from "../src/core/ai/types";
import type {
  AiChatRequest,
  AiConnectionTestResult,
  AiProviderConfig,
  AiStreamEvent
} from "../src/core/ai/types";

interface ChatInvocation {
  runId: string;
  providerId: string;
  request: AiChatRequest;
  /** Scheduling context from the renderer (priority + owning task). */
  context?: { priority?: number; taskId?: string };
}

/** Maps a connection-probe result to a scheduler lease outcome. */
function probeOutcome(result: AiConnectionTestResult): { kind: "success" } | { kind: "throttled"; retryAfterMs?: number } | { kind: "error"; category?: string; status?: number } {
  if (result.ok) return { kind: "success" };
  const info = classifyProviderError({ status: result.status, message: result.message, networkError: result.status === undefined });
  if (info.category === "throttled") return { kind: "throttled", retryAfterMs: result.retryAfterMs };
  return { kind: "error", category: info.category, status: result.status };
}

export class AiBridge {
  private readonly store: AiProviderStore;
  private readonly pool = new ProviderSessionPool();
  private readonly runs = new Map<string, AbortController>();
  /**
   * The single reliability runtime for the main process: every chat stream
   * and connection test from every window is scheduled/retried/accounted
   * here, over the same pooled per-provider fetch (proxy behaviour is
   * therefore unchanged by retries - same session, same proxy).
   */
  private readonly runtime: ReliabilityRuntime;

  public constructor(store: AiProviderStore) {
    this.store = store;
    this.runtime = new ReliabilityRuntime({
      onEvent: event => this.broadcastReliabilityEvent(event)
    });
  }

  private broadcastReliabilityEvent(event: ReliabilityEvent): void {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send("ai:reliability-event", event);
    }
  }

  public register(): void {
    ipcMain.handle("ai:getState", async () => {
      await this.store.load();
      return this.store.state();
    });

    ipcMain.handle("ai:saveProvider", async (_event, input) => {
      await this.store.load();
      const info = await this.store.save(input);
      this.pool.invalidate(info.id);
      return info;
    });

    ipcMain.handle("ai:removeProvider", async (_event, id: string) => {
      await this.store.load();
      await this.store.remove(id);
      this.pool.invalidate(id);
    });

    ipcMain.handle("ai:setActive", async (_event, id: string | null) => {
      await this.store.load();
      await this.store.setActive(id);
    });

    ipcMain.handle("ai:clearApiKey", async (_event, id: string) => {
      await this.store.load();
      await this.store.clearApiKey(id);
    });

    ipcMain.handle(
      "ai:testConnection",
      async (_event, request: { providerId?: string; config?: AiProviderConfig }): Promise<AiConnectionTestResult> => {
        await this.store.load();
        const base = request?.providerId ? this.store.get(request.providerId) : undefined;
        const typed = request?.config;
        // A key the user just typed is used for this one probe and never stored.
        const config: AiProviderConfig | undefined = typed
          ? {
              id: typed.id ?? base?.id ?? "probe",
              name: typed.name ?? base?.name ?? "probe",
              baseUrl: typed.baseUrl ?? base?.baseUrl ?? "",
              model: typed.model ?? base?.model ?? "",
              apiKey: typed.apiKey && typed.apiKey.length > 0 ? typed.apiKey : base?.apiKey,
              temperature: typed.temperature,
              maxTokens: typed.maxTokens,
              timeoutMs: typed.timeoutMs,
              extraHeaders: typed.extraHeaders ?? base?.extraHeaders,
              chatPath: typed.chatPath ?? base?.chatPath,
              proxyUrl: typed.proxyUrl ?? base?.proxyUrl,
              requestStreamUsage: typed.requestStreamUsage ?? base?.requestStreamUsage,
              inputPricePer1M: typed.inputPricePer1M ?? base?.inputPricePer1M,
              outputPricePer1M: typed.outputPricePer1M ?? base?.outputPricePer1M,
              capabilities: typed.capabilities ?? base?.capabilities
            }
          : base;
        if (!config) return { ok: false, message: "No provider configured." };
        try {
          // Awaited: if the proxy cannot be configured the probe fails here
          // with that error and no request is ever issued directly.
          const fetchFn = await this.pool.getFetch(config);
          const effective = withCatalogPricing(config);
          return await this.runtime.withLease(effective, { priority: 4 }, async ({ observeHeaders }) => {
            const result = await testProviderConnection(effective, undefined, fetchFn);
            if (result.headers) observeHeaders(result.headers);
            return { value: result, outcome: probeOutcome(result) };
          });
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      }
    );

    ipcMain.handle("ai:setReliabilitySettings", async (_event, settings: Partial<ReliabilitySettings>) => {
      if (settings && typeof settings === "object") this.runtime.setSettings(settings);
    });

    ipcMain.handle("ai:getReliabilitySnapshot", async () => {
      return this.runtime.snapshot();
    });

    ipcMain.handle("ai:clearReliabilityStats", async () => {
      this.runtime.clearStats();
      return this.runtime.snapshot();
    });

    ipcMain.handle("ai:chat", async (event, invocation: ChatInvocation) => {
      await this.store.load();
      void this.runChat(event.sender, invocation);
    });

    ipcMain.handle("ai:cancel", async (_event, runId: string) => {
      const controller = this.runs.get(runId);
      if (controller) controller.abort();
    });
  }

  private async runChat(sender: WebContents, invocation: ChatInvocation): Promise<void> {
    const controller = new AbortController();
    this.runs.set(invocation.runId, controller);
    const emit = (payload: AiStreamEvent): void => {
      if (sender.isDestroyed()) return;
      sender.send("ai:event", { runId: invocation.runId, event: payload, ended: false });
    };
    const emitEnd = (): void => {
      if (sender.isDestroyed()) return;
      // Terminal marker: intermediate error events (auto-retries) must not
      // close the renderer-side stream - only `ended` does.
      sender.send("ai:event", { runId: invocation.runId, event: null, ended: true });
    };

    try {
      const stored = this.store.get(invocation.providerId);
      if (!stored) {
        emit({ type: "error", message: "The selected AI provider no longer exists." });
        return;
      }
      if (!stored.apiKey) {
        emit({
          type: "error",
          message: "No API key is stored for this provider. Open AI settings and save one first."
        });
        return;
      }
      if (!stored.baseUrl.trim()) {
        emit({ type: "error", message: "The provider has no base URL configured." });
        return;
      }
      const provider = withCatalogPricing(stored);

      const request: AiChatRequest = {
        messages: invocation.request.messages,
        tools: invocation.request.tools ?? [],
        temperature: invocation.request.temperature,
        maxTokens: invocation.request.maxTokens
      };

      // Awaited transport: proxy configuration failures surface as an error
      // event before any traffic; streaming/tool-calling/cancellation then
      // run over the already-configured session fetch. The reliability
      // runtime schedules/retries over this exact fetch - same provider,
      // model, credentials and proxy on every attempt (no fallback).
      const fetchFn = await this.pool.getFetch(provider);
      const raw: RawChatFn = (cfg, req, sig) => streamChatCompletion(cfg, req, sig, fetchFn);
      const priority = ((invocation.context?.priority ?? 1) as RunContext["priority"]);
      const context: RunContext = {
        priority: priority >= 1 && priority <= 5 ? priority : 1,
        taskId: invocation.context?.taskId
      };
      for await (const event of this.runtime.streamChatCompletion(provider, request, raw, {
        signal: controller.signal,
        context
      })) {
        emit(event);
      }
    } catch (error) {
      emit({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      emitEnd();
      this.runs.delete(invocation.runId);
    }
  }

  public dispose(): void {
    for (const controller of this.runs.values()) controller.abort();
    this.runs.clear();
    this.runtime.dispose();
    this.pool.dispose();
  }
}
