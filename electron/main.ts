import { app, BrowserWindow, ipcMain, dialog, Menu, shell, Notification } from "electron";
import { fileURLToPath } from "node:url";
import { dirname, extname, join } from "node:path";
import { readFile, writeFile, mkdir, readdir, stat, rm, access } from "node:fs/promises";
import { homedir } from "node:os";
import { createServer } from "node:http";
import { DiscordRpcManager, DiscordActivityState } from "./DiscordRpcManager";
import { AutoUpdaterManager } from "./AutoUpdaterManager";
import { AiBridge } from "./AiBridge";
import { AiProviderStore } from "./ai/AiProviderStore";
import { ProviderSessionPool } from "./ai/ProviderSessions";
import { streamChatCompletion, testProviderConnection } from "../src/core/ai/AiProviderClient";
import { ReliabilityRuntime } from "../src/core/ai/reliability/ReliabilityRuntime";
import type { AiProviderConfig, AiStreamEvent } from "../src/core/ai/types";
import { startHttpProxyTestServer, startProxyTargetServer, startSocks5TestServer } from "./smoke/proxyTestServers";

const __dirname = dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;

/**
 * Headless self-test mode (`jsonforge --smoke-test`). Used by CI and by the
 * Linux packaging verification to prove the packaged app boots, renders the
 * shell, wires the preload bridge, initialises AI provider storage and runs
 * a full AI agent task (mock OpenAI-compatible server -> IPC streaming ->
 * tool execution -> per-task undo/redo) inside the real renderer.
 * Prints one line `JF_SMOKE_RESULT {...}` and exits 0 (pass) or 1 (fail).
 */
const SMOKE_MODE = process.argv.includes("--smoke-test");

interface SmokeCheck {
  name: string;
  ok: boolean;
  detail?: string;
}


// ---------------------------------------------------------------------------
// Mock OpenAI-compatible streaming server for the smoke test.
//
// Speaks just enough of the chat-completions SSE protocol for the agent loop:
// the first request gets an `add_element` tool call (panel), the second gets
// another `add_element` (label inside the panel, using the id from the tool
// result), and the third gets a final text answer.
// ---------------------------------------------------------------------------

interface MockAiServer {
  baseUrl: string;
  close(): Promise<void>;
}

function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function mockToolCallChunk(callId: string, name: string, args: Record<string, unknown>): string {
  return sseChunk({
    id: "chatcmpl-smoke",
    object: "chat.completion.chunk",
    created: 0,
    model: "smoke-model",
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }
          ]
        },
        finish_reason: null
      }
    ]
  });
}

function mockTextChunk(text: string): string {
  return sseChunk({
    id: "chatcmpl-smoke",
    object: "chat.completion.chunk",
    created: 0,
    model: "smoke-model",
    choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }]
  });
}

async function startMockAiServer(): Promise<MockAiServer> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      let toolResults = 0;
      let panelId: string | null = null;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        for (const message of body.messages ?? []) {
          if (message.role !== "tool") continue;
          toolResults += 1;
          if (typeof message.content === "string") {
            try {
              const parsed = JSON.parse(message.content) as { result?: { id?: string } };
              if (parsed.result?.id) panelId = parsed.result.id;
            } catch {
              /* not a JSON tool result */
            }
          }
        }
      } catch {
        /* malformed body - fall through to the final text answer */
      }

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (toolResults === 0) {
        res.end(
          mockToolCallChunk("call_smoke_1", "add_element", {
            typeId: "panel",
            name: "smoke_panel",
            properties: { size: [300, 200] }
          }) + "data: [DONE]\n\n"
        );
      } else if (toolResults === 1) {
        res.end(
          mockToolCallChunk("call_smoke_2", "add_element", {
            typeId: "label",
            name: "smoke_label",
            ...(panelId ? { parentId: panelId } : {}),
            properties: { text: "Smoke" }
          }) + "data: [DONE]\n\n"
        );
      } else {
        res.end(mockTextChunk("Smoke task complete.") + "data: [DONE]\n\n");
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
  };
}

class SmokeRunner {
  public async run(window: BrowserWindow, aiStore: AiProviderStore): Promise<number> {
    const checks: SmokeCheck[] = [];
    const add = (name: string, ok: boolean, detail?: string): void => {
      checks.push({ name, ok, detail });
    };

    try {
      add("platform", true, `${process.platform}/${process.arch}`);
      add("packaged", app.isPackaged, app.isPackaged ? app.getVersion() : "dev");
      add("electron-version", true, process.versions.electron);

      // Preload bridge is exposed in the renderer.
      const bridge = (await window.webContents.executeJavaScript(
        `JSON.stringify({ hasBridge: Boolean(window.jsonforge), ai: typeof window.jsonforge?.ai?.getState === "function", fs: typeof window.jsonforge?.fs?.readFile === "function" })`
      )) as string;
      const bridgeInfo = JSON.parse(bridge) as { hasBridge: boolean; ai: boolean; fs: boolean };
      add("preload-bridge", bridgeInfo.hasBridge && bridgeInfo.ai, bridge);

      // The React app rendered its shell.
      const dom = (await window.webContents.executeJavaScript(
        `JSON.stringify({ app: Boolean(document.querySelector(".jf-app")), menubar: Boolean(document.querySelector(".jf-menubar")), text: (document.body.innerText || "").slice(0, 200) })`
      )) as string;
      const domInfo = JSON.parse(dom) as { app: boolean; menubar: boolean; text: string };
      add("renderer-shell", domInfo.app, domInfo.text.slice(0, 60));
      add("renderer-menubar", domInfo.menubar || /JsonForge|File|Edit/i.test(domInfo.text), domInfo.text.slice(0, 60));

      // The AI bridge answers IPC and never returns the API key.
      const state = aiStore.state();
      add("ai-store-state", typeof state.credentialStorage === "string", `${state.credentialStorage}/${state.storageBackend}`);

      const saved = await aiStore.save({
        name: "smoke",
        baseUrl: "http://127.0.0.1:1/v1",
        model: "smoke-model",
        apiKey: "smoke-secret-key"
      });
      const serialized = JSON.stringify(saved);
      add("ai-key-not-in-info", saved.hasApiKey && !serialized.includes("smoke-secret-key"), `secure=${saved.secure}`);
      add("ai-key-readable-main", aiStore.get(saved.id)?.apiKey === "smoke-secret-key");
      await aiStore.remove(saved.id);

      // Bundled icons exist next to the app resources.
      const iconFile = join(process.resourcesPath ?? __dirname, "icons", "png", "512x512.png");
      let iconOk = false;
      try {
        await access(iconFile);
        iconOk = true;
      } catch {
        iconOk = false;
      }
      add("icon-resource", iconOk, iconFile);

      // Renderer IPC round-trip through the real preload API.
      const ipcResult = (await window.webContents.executeJavaScript(
        `window.jsonforge.ai.getState().then(s => JSON.stringify({ ok: true, storage: s.credentialStorage })).catch(e => JSON.stringify({ ok: false, error: String(e) }))`
      )) as string;
      const ipc = JSON.parse(ipcResult) as { ok: boolean; storage?: string; error?: string };
      add("ai-ipc-roundtrip", ipc.ok, ipc.storage ?? ipc.error);

      // Full AI agent loop inside the packaged app: a mock OpenAI-compatible
      // server streams tool calls over real IPC, the renderer executes them
      // against the project, and one Undo/Redo reverts/restores the task.
      let mock: MockAiServer | null = null;
      let agentProviderId: string | null = null;
      try {
        mock = await startMockAiServer();
        const agentProvider = await aiStore.save({
          name: "smoke-agent",
          baseUrl: mock.baseUrl,
          model: "smoke-model",
          apiKey: "smoke-agent-key"
        });
        agentProviderId = agentProvider.id;

        const driver = `(async () => {
          const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
          const out = { ok: false, stage: "boot", detail: "", afterTask: [], afterUndo: [], afterRedo: [] };
          try {
            for (let i = 0; i < 100 && !window.__jfSmoke; i++) await sleep(100);
            const smoke = window.__jfSmoke;
            if (!smoke) { out.stage = "hook"; out.detail = "window.__jfSmoke missing"; return JSON.stringify(out); }
            const { Container, useAgentStore, agentService, projectController, HistoryService } = smoke;

            out.stage = "create-project";
            projectController.createProject("Smoke Project", "smoke_ns", "blank");

            out.stage = "init-store";
            await useAgentStore.getState().init();
            await useAgentStore.getState().selectProvider(${JSON.stringify(agentProviderId)});

            out.stage = "send";
            await useAgentStore.getState().send("Add a panel named smoke_panel with a label named smoke_label inside it.");

            out.stage = "wait-idle";
            for (let i = 0; i < 300; i++) {
              const snap = agentService.getSnapshot();
              if (snap.status === "idle") break;
              if (i === 299) { out.detail = "agent never went idle: " + JSON.stringify({ status: snap.status, error: snap.error }); return JSON.stringify(out); }
              await sleep(100);
            }

            const names = () => {
              const tree = projectController.getProjectTree();
              const found = [];
              const walk = node => { if (!node) return; found.push(node.name); (node.children || []).forEach(walk); };
              walk(tree.tree);
              return found;
            };

            out.stage = "check-task";
            out.afterTask = names();
            if (!out.afterTask.includes("smoke_panel") || !out.afterTask.includes("smoke_label")) {
              out.detail = "elements missing after task: " + out.afterTask.join(",");
              return JSON.stringify(out);
            }

            out.stage = "undo";
            Container.resolve(HistoryService.NAME).undo();
            out.afterUndo = names();
            if (out.afterUndo.includes("smoke_panel") || out.afterUndo.includes("smoke_label")) {
              out.detail = "elements still present after undo: " + out.afterUndo.join(",");
              return JSON.stringify(out);
            }

            out.stage = "redo";
            Container.resolve(HistoryService.NAME).redo();
            out.afterRedo = names();
            if (!out.afterRedo.includes("smoke_panel") || !out.afterRedo.includes("smoke_label")) {
              out.detail = "elements missing after redo: " + out.afterRedo.join(",");
              return JSON.stringify(out);
            }

            out.ok = true;
            out.stage = "done";
          } catch (error) {
            out.detail = String(error && error.stack ? error.stack : error);
          }
          return JSON.stringify(out);
        })()`;
        const raw = (await window.webContents.executeJavaScript(driver)) as string;
        const result = JSON.parse(raw) as {
          ok: boolean;
          stage: string;
          detail?: string;
          afterTask?: string[];
          afterUndo?: string[];
          afterRedo?: string[];
        };
        add("agent-e2e-task", result.ok, result.detail || result.stage);
        add("agent-e2e-undo", (result.afterUndo ?? []).indexOf("smoke_panel") === -1, (result.afterUndo ?? []).join(","));
        add("agent-e2e-redo", (result.afterRedo ?? []).indexOf("smoke_panel") !== -1, (result.afterRedo ?? []).join(","));
      } catch (error) {
        add("agent-e2e", false, error instanceof Error ? error.message : String(error));
      } finally {
        if (agentProviderId) {
          try {
            await aiStore.remove(agentProviderId);
          } catch {
            /* best effort cleanup */
          }
        }
        await mock?.close();
      }
    // ------------------------------------------------------------------
    // Real Electron proxy transport checks. These exercise the actual
    // Chromium stack - session.fromPartition() + awaited setProxy() +
    // session.fetch() - against local SOCKS5 / authenticated HTTP proxy
    // servers and a local SSE target. They prove the per-provider proxy
    // configuration (e.g. socks5://127.0.0.1:20170) works in the packaged
    // app, that a dead proxy fails loudly with zero direct requests, and
    // that providers cannot interfere with each other.
    // ------------------------------------------------------------------
    {
      const pool = new ProviderSessionPool();
      const socks = await startSocks5TestServer(20170).catch(() => startSocks5TestServer());
      const socksSecond = await startSocks5TestServer();
      const httpProxy = await startHttpProxyTestServer({ username: "alice", password: "s3cret" });
      const target = await startProxyTargetServer();
      const withTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
        Promise.race([
          promise,
          new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms))
        ]);
      const cfgFor = (id: string, proxyUrl?: string): AiProviderConfig => ({
        id,
        name: id,
        baseUrl: target.baseUrl,
        model: "smoke-model",
        apiKey: "smoke-proxy-key",
        proxyUrl,
        timeoutMs: 20_000
      });
      const collect = async (cfg: AiProviderConfig, signal?: AbortSignal): Promise<AiStreamEvent[]> => {
        const fetchFn = await pool.getFetch(cfg);
        const events: AiStreamEvent[] = [];
        for await (const event of streamChatCompletion(
          cfg,
          { messages: [{ role: "user", content: "hi" }], tools: [] },
          signal,
          fetchFn
        )) {
          events.push(event);
          if (event.type === "error" || event.type === "done") break;
        }
        return events;
      };

      try {
        // 1) SSE streaming through the real SOCKS5 proxy.
        try {
          target.mode = "text";
          const before = target.requests.length;
          const events = await withTimeout(collect(cfgFor("smoke-proxy-a", socks.proxyUrl)), 30_000, "socks5 stream");
          const text = events.filter(e => e.type === "text-delta").map(e => (e.type === "text-delta" ? e.delta : "")).join("");
          const ok =
            text.includes("ready") &&
            events.some(e => e.type === "done") &&
            socks.connections >= 1 &&
            target.requests.length === before + 1;
          add("electron-socks5-stream", ok, `text=${JSON.stringify(text)} socksConns=${socks.connections} targetReqs=${target.requests.length}`);
        } catch (error) {
          add("electron-socks5-stream", false, error instanceof Error ? error.message : String(error));
        }

        // 2) Tool-calling SSE through the same proxy transport.
        try {
          target.mode = "tool";
          const events = await withTimeout(collect(cfgFor("smoke-proxy-a", socks.proxyUrl)), 30_000, "socks5 toolcall");
          const toolEvent = events.find(e => e.type === "tool-calls");
          const ok = toolEvent?.type === "tool-calls" && toolEvent.calls[0]?.name === "get_project_state";
          add("electron-socks5-toolcall", ok, JSON.stringify(events).slice(0, 160));
        } catch (error) {
          add("electron-socks5-toolcall", false, error instanceof Error ? error.message : String(error));
        }

        // 3) Cancellation mid-stream through the proxy.
        try {
          target.mode = "hang";
          const abort = new AbortController();
          const fetchFn = await pool.getFetch(cfgFor("smoke-proxy-a", socks.proxyUrl));
          const collected: string[] = [];
          const drain = (async () => {
            for await (const event of streamChatCompletion(
              cfgFor("smoke-proxy-a", socks.proxyUrl),
              { messages: [{ role: "user", content: "hi" }], tools: [] },
              abort.signal,
              fetchFn
            )) {
              if (event.type === "text-delta") {
                collected.push(event.delta);
                abort.abort();
              }
              if (event.type === "error" || event.type === "done") break;
            }
          })();
          await withTimeout(drain.catch(() => undefined), 15_000, "socks5 cancel");
          const ok = collected.join("").includes("hel") && !collected.join("").includes("lo");
          add("electron-socks5-cancel", ok, `collected=${JSON.stringify(collected.join(""))}`);
        } catch (error) {
          add("electron-socks5-cancel", false, error instanceof Error ? error.message : String(error));
        }

        // 3b) TokenRouter-shaped reliability flow through the SOCKS5 proxy:
        //     429 + Retry-After first, then SSE + usage chunk on the retry -
        //     same session/proxy, same model, Bearer auth on every attempt.
        try {
          target.mode = "tokenrouter-throttle";
          const cfg = cfgFor("smoke-tokenrouter", socks.proxyUrl);
          cfg.model = "deepseek/deepseek-v4.1-flash-1214-free";
          const fetchFn = await pool.getFetch(cfg);
          const runtime = new ReliabilityRuntime();
          const beforeReqs = target.requests.length;
          const beforeConns = socks.connections;
          const events: AiStreamEvent[] = [];
          await withTimeout(
            (async () => {
              for await (const event of runtime.streamChatCompletion(
                cfg,
                { messages: [{ role: "user", content: "hi" }], tools: [] },
                (c, r, sig) => streamChatCompletion(c, r, sig, fetchFn),
                { context: { priority: 1 } }
              )) {
                events.push(event);
              }
            })(),
            30_000,
            "tokenrouter reliability"
          );
          runtime.dispose();
          const text = events.filter(e => e.type === "text-delta").map(e => (e.type === "text-delta" ? e.delta : "")).join("");
          const newReqs = target.requests.slice(beforeReqs);
          const ok =
            text.includes("ready") &&
            events.some(e => e.type === "retry-status") &&
            events.some(e => e.type === "usage") &&
            events.some(e => e.type === "done") &&
            newReqs.length === 2 &&
            newReqs.every(r => r.hasAuth && r.authorization === "Bearer smoke-proxy-key") &&
            socks.connections > beforeConns;
          add(
            "electron-tokenrouter-reliability",
            ok,
            `text=${JSON.stringify(text)} reqs=${newReqs.length} socksDelta=${socks.connections - beforeConns} events=${events.map(e => e.type).join(",")}`
          );
        } catch (error) {
          add("electron-tokenrouter-reliability", false, error instanceof Error ? error.message : String(error));
        } finally {
          target.mode = "text";
        }

        // 4) Unavailable SOCKS5 proxy: clear error, ZERO direct requests.
        try {
          const probe = await startSocks5TestServer();
          const deadPort = probe.port;
          await probe.close();
          const before = target.requests.length;
          const events = await withTimeout(
            collect(cfgFor("smoke-proxy-dead", `socks5://127.0.0.1:${deadPort}`)),
            45_000,
            "dead socks5"
          );
          const errorEvent = events.find(e => e.type === "error");
          const message = errorEvent?.type === "error" ? errorEvent.message : "";
          const ok =
            Boolean(errorEvent) &&
            message.includes(`127.0.0.1:${deadPort}`) &&
            /proxy/i.test(message) &&
            target.requests.length === before;
          add("electron-socks5-unavailable-no-fallback", ok, `message=${message.slice(0, 180)} targetReqs=${target.requests.length - before}`);
        } catch (error) {
          add("electron-socks5-unavailable-no-fallback", false, error instanceof Error ? error.message : String(error));
        }

        // 5) Authenticated SOCKS5 is rejected up front (Chromium SOCKS is
        //    unauthenticated) - no request is issued at all.
        try {
          const before = target.requests.length;
          let rejected: string | null = null;
          try {
            await pool.getFetch(cfgFor("smoke-proxy-auth", `socks5://alice:s3cret@127.0.0.1:${socks.port}`));
          } catch (error) {
            rejected = error instanceof Error ? error.message : String(error);
          }
          const ok = Boolean(rejected) && /not supported|unauthenticated/i.test(rejected ?? "") && target.requests.length === before;
          add("electron-socks5-auth-unsupported", ok, `rejected=${(rejected ?? "none").slice(0, 160)}`);
        } catch (error) {
          add("electron-socks5-auth-unsupported", false, error instanceof Error ? error.message : String(error));
        }

        // 6) Changing a provider's proxy reroutes subsequent requests.
        try {
          target.mode = "text";
          const socksBefore = socks.connections;
          const secondBefore = socksSecond.connections;
          const result = await withTimeout(
            testProviderConnection(cfgFor("smoke-proxy-a", socksSecond.proxyUrl), undefined, await pool.getFetch(cfgFor("smoke-proxy-a", socksSecond.proxyUrl))),
            30_000,
            "socks5 config change"
          );
          const ok = result.ok && socksSecond.connections > secondBefore && socks.connections === socksBefore;
          add("electron-socks5-config-change", ok, `ok=${result.ok} second=${socksSecond.connections} first=${socks.connections}`);
        } catch (error) {
          add("electron-socks5-config-change", false, error instanceof Error ? error.message : String(error));
        }

        // 7) Provider isolation: a direct provider and a proxied provider
        //    operate side by side without interfering.
        try {
          const secondBefore = socksSecond.connections;
          const direct = await withTimeout(
            testProviderConnection(cfgFor("smoke-proxy-direct"), undefined, await pool.getFetch(cfgFor("smoke-proxy-direct"))),
            30_000,
            "direct provider"
          );
          const directOk = direct.ok && socksSecond.connections === secondBefore;
          // Drop pooled tunnels so the proxied request must open a NEW
          // connection to the proxy (a reused keep-alive tunnel would not
          // increment the proxy's connection counter).
          pool.invalidate("smoke-proxy-a");
          const proxied = await withTimeout(
            testProviderConnection(cfgFor("smoke-proxy-a", socksSecond.proxyUrl), undefined, await pool.getFetch(cfgFor("smoke-proxy-a", socksSecond.proxyUrl))),
            30_000,
            "proxied provider"
          );
          const ok = directOk && proxied.ok && socksSecond.connections > secondBefore;
          add("electron-proxy-provider-isolation", ok, `direct=${direct.ok}/${socksSecond.connections === secondBefore} proxied=${proxied.ok}`);
        } catch (error) {
          add("electron-proxy-provider-isolation", false, error instanceof Error ? error.message : String(error));
        }

        // 8) HTTP proxy authentication via Electron's login handler.
        try {
          target.mode = "text";
          const cfg = cfgFor("smoke-http-auth", httpProxy.proxyUrl);
          const result = await withTimeout(
            testProviderConnection(cfg, undefined, await pool.getFetch(cfg)),
            30_000,
            "http proxy auth"
          );
          const ok = result.ok && httpProxy.authedRequests >= 1;
          add("electron-http-proxy-auth", ok, `ok=${result.ok} authed=${httpProxy.authedRequests} challenges=${httpProxy.challenges} msg=${result.ok ? "" : result.message.slice(0, 140)}`);
        } catch (error) {
          add("electron-http-proxy-auth", false, error instanceof Error ? error.message : String(error));
        }

        // 9) Wrong HTTP proxy password fails cleanly (no password leakage,
        //    no direct fallback to the target). Uses its OWN proxy endpoint
        //    so the credential-conflict guard (check 10) does not mask the
        //    genuine authentication failure being exercised here.
        try {
          const wrongProxy = await startHttpProxyTestServer({ username: "alice", password: "s3cret" });
          try {
            const before = target.requests.length;
            const cfg = cfgFor("smoke-http-wrong", `http://alice:wrongpass@127.0.0.1:${wrongProxy.port}`);
            const result = await withTimeout(
              testProviderConnection(cfg, undefined, await pool.getFetch(cfg)),
              45_000,
              "http proxy wrong password"
            );
            const ok =
              !result.ok &&
              !result.message.includes("wrongpass") &&
              !result.message.includes("s3cret") &&
              target.requests.length === before;
            add("electron-http-proxy-auth-rejected", ok, `ok=${result.ok} msg=${result.message.slice(0, 160)} leaked=${target.requests.length - before}`);
          } finally {
            pool.invalidate("smoke-http-wrong");
            await wrongProxy.close().catch(() => undefined);
          }
        } catch (error) {
          add("electron-http-proxy-auth-rejected", false, error instanceof Error ? error.message : String(error));
        }

        // 10) Two providers on one proxy endpoint with different
        //     credentials: the conflicting configuration is rejected
        //     explicitly instead of risking mixed-up credentials.
        try {
          let rejected: string | null = null;
          try {
            await pool.getFetch(cfgFor("smoke-http-conflict", `http://bob:hunter2@127.0.0.1:${httpProxy.port}`));
          } catch (error) {
            rejected = error instanceof Error ? error.message : String(error);
          }
          const ok = Boolean(rejected) && /different credentials/i.test(rejected ?? "") && !(rejected ?? "").includes("hunter2");
          add("electron-http-proxy-credential-conflict", ok, `rejected=${(rejected ?? "none").slice(0, 160)}`);
        } catch (error) {
          add("electron-http-proxy-credential-conflict", false, error instanceof Error ? error.message : String(error));
        }
      } finally {
        pool.dispose();
        await socks.close().catch(() => undefined);
        await socksSecond.close().catch(() => undefined);
        await httpProxy.close().catch(() => undefined);
        await target.close().catch(() => undefined);
      }
    }

    } catch (error) {
      add("smoke-exception", false, error instanceof Error ? error.message : String(error));
    }

    const ok = checks.every(check => check.ok);
    console.log(`JF_SMOKE_RESULT ${JSON.stringify({ ok, checks })}`);
    return ok ? 0 : 1;
  }
}

class PendingOpenQueue {
  private path: string | null = null;
  private listeners = new Set<(path: string) => void>();

  public enqueue(path: string): void {
    this.path = path;
    for (const listener of this.listeners) listener(path);
  }

  public consume(): string | null {
    const next = this.path;
    this.path = null;
    return next;
  }

  public subscribe(listener: (path: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

class WindowManager {
  private window: BrowserWindow | null = null;
  private readonly pending: PendingOpenQueue;

  public constructor(pending: PendingOpenQueue) {
    this.pending = pending;
  }

  public create(): BrowserWindow {
    this.window = new BrowserWindow({
      width: 1600,
      height: 1000,
      minWidth: 1024,
      minHeight: 700,
      backgroundColor: "#1b1b1f",
      autoHideMenuBar: true,
      title: "JsonForge",
      icon: this.iconPath(),
      webPreferences: {
        preload: join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });

    if (isDev && process.env.VITE_DEV_SERVER_URL) {
      this.window.loadURL(process.env.VITE_DEV_SERVER_URL);
      this.window.webContents.openDevTools({ mode: "detach" });
    } else {
      this.window.loadFile(join(__dirname, "..", "dist", "index.html"), SMOKE_MODE ? { query: { smoke: "1" } } : undefined);
    }

    this.window.webContents.on("did-finish-load", () => {
      const path = this.pending.consume();
      if (path) this.window?.webContents.send("file:openRequested", path);
    });

    this.window.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url);
      return { action: "deny" };
    });

    this.window.on("closed", () => {
      this.window = null;
    });

    return this.window;
  }

  public get(): BrowserWindow | null {
    return this.window;
  }

  public focus(): void {
    if (!this.window) return;
    if (this.window.isMinimized()) this.window.restore();
    this.window.focus();
  }

  private iconPath(): string | undefined {
    if (process.platform === "win32") return join(process.resourcesPath ?? __dirname, "icons", "icon.ico");
    if (process.platform === "darwin") return join(process.resourcesPath ?? __dirname, "icons", "icon.icns");
    return join(process.resourcesPath ?? __dirname, "icons", "png", "512x512.png");
  }
}

class FileBridge {
  public register(): void {
    ipcMain.handle("fs:readFile", async (_e, path: string, encoding?: BufferEncoding) => {
      return await readFile(path, encoding ?? "utf-8");
    });
    ipcMain.handle("fs:writeFile", async (_e, path: string, data: string) => {
      await writeFile(path, data, "utf-8");
    });
    ipcMain.handle("fs:writeBinaryFile", async (_e, path: string, data: Uint8Array) => {
      await writeFile(path, Buffer.from(data));
    });
    ipcMain.handle("fs:mkdir", async (_e, path: string) => {
      await mkdir(path, { recursive: true });
    });
    ipcMain.handle("fs:readdir", async (_e, path: string) => {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.map(entry => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile()
      }));
    });
    ipcMain.handle("fs:stat", async (_e, path: string) => {
      const s = await stat(path);
      return { size: s.size, mtimeMs: s.mtimeMs, isDir: s.isDirectory() };
    });
    ipcMain.handle("fs:rm", async (_e, path: string) => {
      await rm(path, { recursive: true, force: true });
    });
  }
}

/**
 * Where the Minecraft installations of this machine keep their worlds.
 *
 * Bedrock on Windows stores them under the UWP package; the Linux and macOS
 * ports both go through mcpelauncher, which mirrors the same `com.mojang` tree
 * either in its own data directory or inside the Flatpak sandbox.
 */
function worldRoots(): string[] {
  const home = homedir();
  const tail = join("games", "com.mojang", "minecraftWorlds");
  const roots: string[] = [];

  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    roots.push(join(local, "Packages", "Microsoft.MinecraftUWP_8wekyb3d8bbwe", "LocalState", tail));
    roots.push(join(local, "Packages", "Microsoft.MinecraftWindowsBeta_8wekyb3d8bbwe", "LocalState", tail));
  } else if (process.platform === "darwin") {
    roots.push(join(home, "Library", "Application Support", "mcpelauncher", tail));
  } else {
    roots.push(join(home, ".var", "app", "io.mrarm.mcpelauncher", "data", "mcpelauncher", tail));
    roots.push(join(home, ".local", "share", "mcpelauncher", tail));
  }

  return roots;
}

class WorldBridge {
  public register(): void {
    ipcMain.handle("worlds:list", async () => {
      const worlds: Array<{ path: string; name: string; folder: string }> = [];

      for (const root of worldRoots()) {
        let entries;
        try {
          entries = await readdir(root, { withFileTypes: true });
        } catch {
          // The launcher is simply not installed on this machine.
          continue;
        }

        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const path = join(root, entry.name);
          let name = entry.name;
          try {
            name = (await readFile(join(path, "levelname.txt"), "utf-8")).trim() || entry.name;
          } catch {
            // A folder without a level name is still a world worth listing.
          }
          worlds.push({ path, name, folder: entry.name });
        }
      }

      return worlds.sort((a, b) => a.name.localeCompare(b.name));
    });
  }
}

class DialogBridge {
  public register(window: () => BrowserWindow | null): void {
    ipcMain.handle("dialog:openFile", async (_e, filters?: Electron.FileFilter[]) => {
      const win = window();
      if (!win) return null;
      const result = await dialog.showOpenDialog(win, {
        properties: ["openFile"],
        filters: filters ?? [{ name: "All", extensions: ["*"] }]
      });
      return result.canceled ? null : result.filePaths[0];
    });
    ipcMain.handle("dialog:openDirectory", async () => {
      const win = window();
      if (!win) return null;
      const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
      return result.canceled ? null : result.filePaths[0];
    });
    ipcMain.handle("dialog:saveFile", async (_e, defaultPath?: string, filters?: Electron.FileFilter[]) => {
      const win = window();
      if (!win) return null;
      const result = await dialog.showSaveDialog(win, {
        defaultPath,
        filters: filters ?? [{ name: "JSON", extensions: ["json"] }]
      });
      return result.canceled ? null : result.filePath;
    });
  }
}

class AppMenu {
  public build(window: BrowserWindow): void {
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: "File",
        submenu: [
          { label: "New Project", accelerator: "CmdOrCtrl+N", click: () => window.webContents.send("menu:newProject") },
          { label: "Open .jfproject...", accelerator: "CmdOrCtrl+O", click: () => window.webContents.send("menu:openProject") },
          { label: "Save .jfproject", accelerator: "CmdOrCtrl+S", click: () => window.webContents.send("menu:save") },
          { label: "Save As...", accelerator: "CmdOrCtrl+Shift+S", click: () => window.webContents.send("menu:saveAs") },
          { type: "separator" },
          { label: "Import JSON UI...", click: () => window.webContents.send("menu:importJsonUi") },
          { label: "Export JSON UI...", click: () => window.webContents.send("menu:exportJsonUi") },
          { type: "separator" },
          { role: "quit" }
        ]
      },
      {
        label: "Edit",
        submenu: [
          { label: "Undo", accelerator: "CmdOrCtrl+Z", click: () => window.webContents.send("menu:undo") },
          { label: "Redo", accelerator: "CmdOrCtrl+Shift+Z", click: () => window.webContents.send("menu:redo") },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "delete" },
          { type: "separator" },
          { label: "Settings", accelerator: "CmdOrCtrl+,", click: () => window.webContents.send("menu:settings") }
        ]
      },
      {
        label: "AI",
        submenu: [
          { label: "AI Provider Settings...", click: () => window.webContents.send("menu:aiSettings") }
        ]
      },
      {
        label: "View",
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "togglefullscreen" }
        ]
      },
      {
        label: "Help",
        submenu: [
          { label: "About JsonForge", click: () => window.webContents.send("menu:about") }
        ]
      }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }
}

function parseProjectArg(argv: string[]): string | null {
  for (const arg of argv) {
    if (extname(arg).toLowerCase() === ".jfproject") return arg;
  }
  return null;
}

class DiscordBridge {
  public constructor(private readonly rpc: DiscordRpcManager) {}

  public register(): void {
    ipcMain.handle("discord:setActivity", (_e, activity: DiscordActivityState) => {
      this.rpc.setActivity(activity);
    });
    ipcMain.handle("discord:setIdle", () => {
      this.rpc.setIdle();
    });
  }
}

/**
 * Native desktop notifications (Linux libnotify via the system daemon -
 * including Linux Mint XFCE's xfce4-notifyd - Windows banners, macOS
 * notifications). Clicking one focuses the app and tells the renderer which
 * notification id was activated.
 */
class NotificationBridge {
  public constructor(private readonly window: () => BrowserWindow | null) {}

  public register(): void {
    ipcMain.handle("notify:show", (_event, payload: { id: string; title: string; body?: string }) => {
      try {
        if (!payload?.title || !Notification.isSupported()) return;
        const notification = new Notification({
          title: payload.title,
          body: payload.body ?? "",
          silent: false
        });
        notification.on("click", () => {
          const win = this.window();
          if (win) {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
            win.webContents.send("notify:clicked", { id: payload.id });
          }
        });
        notification.show();
      } catch {
        /* native delivery unavailable - the in-app center still works */
      }
    });
  }
}

class JsonForgeApp {
  private readonly pending = new PendingOpenQueue();
  private readonly windowManager = new WindowManager(this.pending);
  private readonly fileBridge = new FileBridge();
  private readonly worldBridge = new WorldBridge();
  private readonly dialogBridge = new DialogBridge();
  private readonly appMenu = new AppMenu();
  private readonly discordRpc = new DiscordRpcManager();
  private readonly discordBridge = new DiscordBridge(this.discordRpc);
  private readonly aiStore = new AiProviderStore();
  private readonly aiBridge = new AiBridge(this.aiStore);
  private readonly notificationBridge = new NotificationBridge(() => this.windowManager.get());
  private readonly updater = new AutoUpdaterManager();

  public bootstrap(): void {
    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      app.quit();
      return;
    }

    if (SMOKE_MODE) {
      // Headless self-test: boot the real window, run the checks, exit with
      // the result code. No updater, Discord RPC or menu needed.
      app.whenReady().then(async () => {
        try {
          this.aiBridge.register();
          const window = this.windowManager.create();
          await new Promise<void>(resolve => {
            if (!window.webContents.isLoading()) return resolve();
            window.webContents.once("did-finish-load", () => resolve());
          });
          // Give React a moment to paint the shell.
          await new Promise(resolve => setTimeout(resolve, 1200));
          const code = await new SmokeRunner().run(window, this.aiStore);
          app.exit(code);
        } catch (error) {
          console.log(
            `JF_SMOKE_RESULT ${JSON.stringify({ ok: false, checks: [{ name: "smoke-boot", ok: false, detail: error instanceof Error ? error.message : String(error) }] })}`
          );
          app.exit(1);
        }
      });
      return;
    }

    app.on("second-instance", (_event, argv) => {
      const path = parseProjectArg(argv);
      if (path) this.pending.enqueue(path);
      this.windowManager.focus();
      const window = this.windowManager.get();
      if (window) window.webContents.send("file:openRequested", path);
    });

    app.on("open-file", (event, path) => {
      event.preventDefault();
      this.pending.enqueue(path);
      const window = this.windowManager.get();
      if (window) window.webContents.send("file:openRequested", path);
    });

    app.whenReady().then(() => {
      const fromArgv = parseProjectArg(process.argv.slice(1));
      if (fromArgv) this.pending.enqueue(fromArgv);

      this.fileBridge.register();
      this.worldBridge.register();
      this.dialogBridge.register(() => this.windowManager.get());
      this.discordBridge.register();
      this.aiBridge.register();
      this.notificationBridge.register();
      ipcMain.handle("file:consumeOpenRequest", () => this.pending.consume());

      const window = this.windowManager.create();
      this.appMenu.build(window);
      void this.discordRpc.connect();
      void this.updater.start(() => this.windowManager.get());
    });

    app.on("window-all-closed", () => {
      this.discordRpc.destroy();
      this.aiBridge.dispose();
      if (process.platform !== "darwin") app.quit();
    });

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        const window = this.windowManager.create();
        this.appMenu.build(window);
      }
    });
  }
}

new JsonForgeApp().bootstrap();
