/**
 * Renderer-side view of AI provider credentials.
 *
 * In Electron the provider list - including API keys - lives in the main
 * process; this class only ever receives metadata and a `hasApiKey` flag.
 * In the web build there is no secure store, so keys stay in memory for the
 * lifetime of the tab and only non-secret metadata is written to localStorage.
 */
import { streamChatCompletion, testProviderConnection } from "./AiProviderClient";
import {
  AiChatRequest,
  AiConnectionTestResult,
  AiProviderConfig,
  AiProviderError,
  AiProviderInfo,
  AiProviderStoreState,
  AiStreamEvent,
  isRedactedProxyUrl,
  parseProxyUrl,
  proxyModeOf,
  rebuildProxyUrl,
  redactProxyUrl
} from "./types";

export type AiProviderInput = Omit<AiProviderConfig, "id"> & { id?: string };

const STORAGE_KEY = "jsonforge.ai.providers.v1";

interface WebPersisted {
  providers: Array<Omit<AiProviderConfig, "apiKey">>;
  activeId: string | null;
}

/** The shape exposed by the Electron preload script. */
interface AiBridgeApi {
  getState(): Promise<AiProviderStoreState>;
  saveProvider(input: AiProviderInput): Promise<AiProviderInfo>;
  removeProvider(id: string): Promise<void>;
  setActive(id: string | null): Promise<void>;
  clearApiKey(id: string): Promise<void>;
  testConnection(request: { providerId?: string; config?: AiProviderConfig }): Promise<AiConnectionTestResult>;
  chat(runId: string, providerId: string, request: AiChatRequest): Promise<void>;
  cancel(runId: string): Promise<void>;
  onEvent(handler: (payload: { runId: string; event: AiStreamEvent }) => void): () => void;
}

function electronApi(): AiBridgeApi | null {
  const api = (window as unknown as { jsonforge?: { ai?: AiBridgeApi } }).jsonforge?.ai;
  return api ?? null;
}

/** Event queue turning the IPC event channel into an async generator. */
class RunStream {
  private readonly queue: AiStreamEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  public push(event: AiStreamEvent): void {
    this.queue.push(event);
    const waiter = this.waiters.shift();
    waiter?.();
  }

  public close(): void {
    this.closed = true;
    while (this.waiters.length > 0) this.waiters.shift()?.();
  }

  public async *events(): AsyncGenerator<AiStreamEvent> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
  }
}

/** In-memory + localStorage store used by the web build. */
class WebProviderStore {
  private providers = new Map<string, AiProviderConfig>();
  private activeId: string | null = null;

  public constructor() {
    this.load();
  }

  private load(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as WebPersisted;
      for (const provider of parsed.providers ?? []) {
        // Keys are never persisted: the web build keeps them in memory only.
        this.providers.set(provider.id, { ...provider, apiKey: undefined });
      }
      this.activeId = parsed.activeId ?? null;
    } catch {
      /* corrupt storage - start empty */
    }
  }

  private persist(): void {
    const payload: WebPersisted = {
      // Neither API keys nor proxy passwords are persisted in the web build.
      providers: [...this.providers.values()].map(({ apiKey: _apiKey, proxyUrl, ...rest }) => ({
        ...rest,
        proxyUrl: redactProxyUrl(proxyUrl)
      })),
      activeId: this.activeId
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      /* private mode - metadata just is not remembered */
    }
  }

  public state(): AiProviderStoreState {
    return {
      providers: this.infos(),
      activeId: this.activeId,
      credentialStorage: "session",
      secureStorageAvailable: false,
      storageBackend: "web",
      storageDescription:
        "This browser build has no OS keychain. API keys stay in memory for this tab only and are never written to storage."
    };
  }

  public infos(): AiProviderInfo[] {
    return [...this.providers.values()].map(provider => ({
      ...provider,
      apiKey: undefined,
      proxyUrl: redactProxyUrl(provider.proxyUrl),
      proxyMode: proxyModeOf(provider.proxyUrl),
      hasApiKey: Boolean(provider.apiKey && provider.apiKey.length > 0),
      secure: false
    }));
  }

  public get(id: string): AiProviderConfig | undefined {
    return this.providers.get(id);
  }

  public save(input: AiProviderInput): AiProviderConfig {
    const id = input.id ?? `provider-${Math.random().toString(36).slice(2, 10)}`;
    const existing = this.providers.get(id);
    // An empty apiKey field means "keep the current key" - the renderer never
    // receives it back, so the settings form cannot echo it.
    const apiKey = input.apiKey === undefined || input.apiKey === null ? existing?.apiKey : input.apiKey || undefined;
    let proxyUrl = existing?.proxyUrl;
    if (input.proxyUrl !== undefined) {
      const raw = (input.proxyUrl ?? "").trim();
      if (!raw) {
        proxyUrl = undefined;
      } else {
        // Validates the URL. A redacted password (`***`) means "keep the
        // password we already have"; a fresh URL replaces credentials.
        const parsed = parseProxyUrl(raw.replace(":***@", "@"));
        const keptPassword =
          isRedactedProxyUrl(raw) && existing?.proxyUrl
            ? parseProxyUrl(existing.proxyUrl).password
            : parsed.password;
        proxyUrl = rebuildProxyUrl({ ...parsed, password: keptPassword });
      }
    }
    const next: AiProviderConfig = {
      id,
      name: input.name.trim() || "AI Provider",
      baseUrl: input.baseUrl.trim(),
      model: input.model.trim(),
      apiKey,
      proxyUrl,
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      timeoutMs: input.timeoutMs,
      extraHeaders: input.extraHeaders,
      chatPath: input.chatPath,
      protocol: "openai-compatible"
    };
    this.providers.set(id, next);
    if (!this.activeId) this.activeId = id;
    this.persist();
    return next;
  }

  public remove(id: string): void {
    this.providers.delete(id);
    if (this.activeId === id) this.activeId = [...this.providers.keys()][0] ?? null;
    this.persist();
  }

  public setActive(id: string | null): void {
    this.activeId = id && this.providers.has(id) ? id : null;
    this.persist();
  }

  public clearApiKey(id: string): void {
    const provider = this.providers.get(id);
    if (!provider) return;
    provider.apiKey = undefined;
    this.persist();
  }
}

export class AiCredentialBridge {
  private readonly web: WebProviderStore | null;
  private readonly electron: AiBridgeApi | null;
  private readonly runs = new Map<string, RunStream>();
  private eventUnsubscribe: (() => void) | null = null;

  public constructor() {
    this.electron = electronApi();
    this.web = this.electron ? null : new WebProviderStore();
    if (this.electron) {
      this.eventUnsubscribe = this.electron.onEvent(payload => {
        const stream = this.runs.get(payload.runId);
        if (!stream) return;
        stream.push(payload.event);
        if (payload.event.type === "done" || payload.event.type === "error") {
          stream.close();
          this.runs.delete(payload.runId);
        }
      });
    }
  }

  public isSecure(): boolean {
    return this.electron !== null;
  }

  public async getState(): Promise<AiProviderStoreState> {
    if (this.electron) return await this.electron.getState();
    return this.web!.state();
  }

  public async saveProvider(input: AiProviderInput): Promise<AiProviderInfo> {
    if (this.electron) return await this.electron.saveProvider(input);
    const saved = this.web!.save(input);
    return this.web!.infos().find(info => info.id === saved.id)!;
  }

  public async removeProvider(id: string): Promise<void> {
    if (this.electron) return await this.electron.removeProvider(id);
    this.web!.remove(id);
  }

  public async setActive(id: string | null): Promise<void> {
    if (this.electron) return await this.electron.setActive(id);
    this.web!.setActive(id);
  }

  public async clearApiKey(id: string): Promise<void> {
    if (this.electron) return await this.electron.clearApiKey(id);
    this.web!.clearApiKey(id);
  }

  /**
   * Tests a connection. `request.config` may carry a key the user just typed
   * and has not saved yet; it is used for this one request only.
   */
  public async testConnection(request: {
    providerId?: string;
    config?: AiProviderConfig;
  }): Promise<AiConnectionTestResult> {
    if (this.electron) return await this.electron.testConnection(request);
    const config = request.config ?? (request.providerId ? this.web!.get(request.providerId) : undefined);
    if (!config) return { ok: false, message: "Provider not found." };
    return await testProviderConnection(config);
  }

  /** Streams a chat completion for a stored provider. */
  public async *chat(providerId: string, request: AiChatRequest, signal?: AbortSignal): AsyncGenerator<AiStreamEvent> {
    if (this.electron) {
      // The run id is minted here so events pushed by the main process before
      // the invoke resolves still find their stream.
      const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const stream = new RunStream();
      this.runs.set(runId, stream);
      const onAbort = () => {
        void this.electron!.cancel(runId);
        stream.close();
      };
      if (signal) {
        if (signal.aborted) {
          this.runs.delete(runId);
          yield { type: "error", message: "Request cancelled." };
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        await this.electron.chat(runId, providerId, request);
        for await (const event of stream.events()) yield event;
      } catch (error) {
        yield { type: "error", message: error instanceof Error ? error.message : String(error) };
      } finally {
        signal?.removeEventListener("abort", onAbort);
        this.runs.delete(runId);
      }
      return;
    }

    const config = this.web!.get(providerId);
    if (!config) {
      yield { type: "error", message: "The selected AI provider no longer exists." };
      return;
    }
    if (!config.apiKey) {
      yield {
        type: "error",
        message: "No API key is set for this provider. Open the AI settings and enter one (the web build keeps it for this session only)."
      };
      return;
    }
    yield* streamChatCompletion(config, request, signal);
  }

  public dispose(): void {
    this.eventUnsubscribe?.();
    this.eventUnsubscribe = null;
  }
}
