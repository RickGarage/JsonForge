import { beforeEach, describe, expect, it, vi } from "vitest";
import { AiCredentialBridge } from "../AiCredentialBridge";
import { testProviderConnection } from "../AiProviderClient";

/**
 * The web fallback store touches localStorage. A tiny in-memory shim keeps
 * these tests runnable without a DOM.
 */
class MemoryStorage {
  private data = new Map<string, string>();
  public getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  public setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  public removeItem(key: string): void {
    this.data.delete(key);
  }
  public clear(): void {
    this.data.clear();
  }
}

function installWindow(storage: MemoryStorage, api?: unknown): void {
  (globalThis as unknown as { window?: unknown; localStorage?: unknown }).window = {
    localStorage: storage,
    jsonforge: api ? { platform: "electron", ai: api } : undefined
  };
  (globalThis as unknown as { localStorage?: unknown }).localStorage = storage;
}

async function collect(gen: AsyncIterable<{ type: string; message?: string; delta?: string }>) {
  const out: Array<{ type: string; message?: string; delta?: string }> = [];
  for await (const event of gen) out.push(event);
  return out;
}

describe("AiCredentialBridge (web fallback)", () => {
  let storage: MemoryStorage;
  let bridge: AiCredentialBridge;

  beforeEach(() => {
    storage = new MemoryStorage();
    installWindow(storage);
    bridge = new AiCredentialBridge();
  });

  it("reports session-only credential storage", async () => {
    const state = await bridge.getState();
    expect(state.credentialStorage).toBe("session");
    expect(state.secureStorageAvailable).toBe(false);
    expect(bridge.isSecure()).toBe(false);
  });

  it("saves providers, never persists the API key and hides it from the info list", async () => {
    const info = await bridge.saveProvider({
      name: "Local",
      baseUrl: "http://localhost:11434/v1",
      model: "llama3",
      apiKey: "sk-session-secret"
    });
    expect(info.hasApiKey).toBe(true);
    expect(info.secure).toBe(false);
    expect(JSON.stringify(info)).not.toContain("sk-session-secret");

    const raw = storage.getItem("jsonforge.ai.providers.v1") ?? "";
    expect(raw).toContain("Local");
    expect(raw).not.toContain("sk-session-secret");

    const state = await bridge.getState();
    expect(state.providers).toHaveLength(1);
    expect(state.activeId).toBe(info.id);
  });

  it("keeps an existing key when saving without one and clears it on request", async () => {
    const info = await bridge.saveProvider({ name: "P", baseUrl: "https://x.test/v1", model: "m", apiKey: "key-1" });
    const updated = await bridge.saveProvider({ id: info.id, name: "Renamed", baseUrl: "https://x.test/v1", model: "m2" });
    expect(updated.hasApiKey).toBe(true);
    expect(updated.name).toBe("Renamed");

    await bridge.clearApiKey(info.id);
    const state = await bridge.getState();
    expect(state.providers[0].hasApiKey).toBe(false);
  });

  it("errors clearly when chatting without a key", async () => {
    const info = await bridge.saveProvider({ name: "P", baseUrl: "https://x.test/v1", model: "m" });
    const events = await collect(bridge.chat(info.id, { messages: [], tools: [] }));
    expect(events[0].type).toBe("error");
    expect(events[0].message).toContain("No API key");
  });

  it("errors when the provider is unknown", async () => {
    const events = await collect(bridge.chat("missing", { messages: [], tools: [] }));
    expect(events[0].message).toContain("no longer exists");
  });

  it("streams from an OpenAI-compatible endpoint using the stored key", async () => {
    const info = await bridge.saveProvider({
      name: "P",
      baseUrl: "https://fake.test/v1",
      model: "m",
      apiKey: "sk-live"
    });
    const encoder = new TextEncoder();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const events = await collect(
      bridge.chat(info.id, { messages: [{ role: "user", content: "hello" }], tools: [] })
    );
    vi.unstubAllGlobals();
    expect(events.some(e => e.type === "text-delta" && e.delta === "Hi")).toBe(true);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer sk-live");
  });

  it("testConnection reports missing provider", async () => {
    const result = await bridge.testConnection({ providerId: "nope" });
    expect(result.ok).toBe(false);
  });
});

describe("AiCredentialBridge (Electron IPC)", () => {
  it("never receives API keys and streams events through the IPC channel", async () => {
    const listeners = new Set<(payload: { runId: string; event: unknown; ended?: boolean }) => void>();
    const sent: Array<{ channel: string; args: unknown[] }> = [];
    const api = {
      getState: async () => ({
        providers: [{ id: "p1", name: "Remote", baseUrl: "https://x.test/v1", model: "m", hasApiKey: true, secure: true }],
        activeId: "p1",
        credentialStorage: "safeStorage",
        secureStorageAvailable: true
      }),
      saveProvider: async (input: unknown) => {
        sent.push({ channel: "saveProvider", args: [input] });
        return { id: "p1", name: "Remote", baseUrl: "https://x.test/v1", model: "m", hasApiKey: true, secure: true };
      },
      removeProvider: async () => {},
      setActive: async () => {},
      clearApiKey: async () => {},
      testConnection: async () => ({ ok: true, message: "Connected" }),
      chat: async (runId: string, _providerId: string, _request: unknown) => {
        void _providerId;
        void _request;
        sent.push({ channel: "chat", args: [runId] });
        // Events are pushed asynchronously after the invoke resolves.
        setTimeout(() => {
          for (const listener of listeners) {
            listener({ runId, event: { type: "text-delta", delta: "Hello from main" }, ended: false });
            listener({ runId, event: { type: "done", finishReason: "stop" }, ended: false });
            // Real main process terminates every run with an explicit marker
            // (intermediate errors from auto-retries must not close early).
            listener({ runId, event: null, ended: true });
          }
        }, 1);
      },
      cancel: async () => {},
      onEvent: (handler: (payload: { runId: string; event: unknown; ended?: boolean }) => void) => {
        listeners.add(handler);
        return () => listeners.delete(handler);
      }
    };
    const storage = new MemoryStorage();
    installWindow(storage, api);
    const bridge = new AiCredentialBridge();
    expect(bridge.isSecure()).toBe(true);

    const state = await bridge.getState();
    expect(state.credentialStorage).toBe("safeStorage");
    expect(state.providers[0].hasApiKey).toBe(true);

    const events = await collect(bridge.chat("p1", { messages: [], tools: [] }));
    expect(events[0]).toMatchObject({ type: "text-delta", delta: "Hello from main" });
    expect(events[1]).toMatchObject({ type: "done" });
    expect(sent.some(s => s.channel === "chat")).toBe(true);

    const saved = await bridge.saveProvider({ name: "Remote", baseUrl: "https://x.test/v1", model: "m", apiKey: "typed-key" });
    expect(saved.hasApiKey).toBe(true);
  });
});

describe("testProviderConnection against a live endpoint", () => {
  it("uses a stubbed fetch end to end", async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ready"}}]}\n\n'));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            }
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        )
      )
    );
    const result = await testProviderConnection({
      id: "p",
      name: "P",
      baseUrl: "http://localhost:1234/v1",
      model: "local",
      apiKey: "k"
    });
    vi.unstubAllGlobals();
    expect(result).toMatchObject({ ok: true, message: "Connected", reply: "ready" });
  });
});
