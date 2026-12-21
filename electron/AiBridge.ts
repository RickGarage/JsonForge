/**
 * IPC bridge for the AI agent.
 *
 * Credentials never cross into the renderer: the renderer asks for provider
 * metadata (with `hasApiKey`), saves providers, and starts chat runs by id.
 * Streamed events flow back on `ai:event`; a run can be cancelled with
 * `ai:cancel`. Nothing here logs an API key or sends one to the renderer.
 */
import { ipcMain, WebContents } from "electron";
import { AiProviderStore } from "./ai/AiProviderStore";
import { ProviderSessionPool } from "./ai/ProviderSessions";
import { streamChatCompletion, testProviderConnection } from "../src/core/ai/AiProviderClient";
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
}

export class AiBridge {
  private readonly store: AiProviderStore;
  private readonly pool = new ProviderSessionPool();
  private readonly runs = new Map<string, AbortController>();

  public constructor(store: AiProviderStore) {
    this.store = store;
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
              proxyUrl: typed.proxyUrl ?? base?.proxyUrl
            }
          : base;
        if (!config) return { ok: false, message: "No provider configured." };
        try {
          // Awaited: if the proxy cannot be configured the probe fails here
          // with that error and no request is ever issued directly.
          const fetchFn = await this.pool.getFetch(config);
          return await testProviderConnection(config, undefined, fetchFn);
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      }
    );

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
      sender.send("ai:event", { runId: invocation.runId, event: payload });
    };

    try {
      const provider = this.store.get(invocation.providerId);
      if (!provider) {
        emit({ type: "error", message: "The selected AI provider no longer exists." });
        return;
      }
      if (!provider.apiKey) {
        emit({
          type: "error",
          message: "No API key is stored for this provider. Open AI settings and save one first."
        });
        return;
      }
      if (!provider.baseUrl.trim()) {
        emit({ type: "error", message: "The provider has no base URL configured." });
        return;
      }

      const request: AiChatRequest = {
        messages: invocation.request.messages,
        tools: invocation.request.tools ?? [],
        temperature: invocation.request.temperature,
        maxTokens: invocation.request.maxTokens
      };

      // Awaited transport: proxy configuration failures surface as an error
      // event before any traffic; streaming/tool-calling/cancellation then
      // run over the already-configured session fetch.
      const fetchFn = await this.pool.getFetch(provider);
      for await (const event of streamChatCompletion(provider, request, controller.signal, fetchFn)) {
        emit(event);
        if (event.type === "error" || event.type === "done") break;
      }
    } catch (error) {
      emit({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      this.runs.delete(invocation.runId);
    }
  }

  public dispose(): void {
    for (const controller of this.runs.values()) controller.abort();
    this.runs.clear();
    this.pool.dispose();
  }
}
