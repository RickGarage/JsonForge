/**
 * GENERIC injectable-transport proxy tests - NOT the Electron stack.
 *
 * A minimal RFC 1928 SOCKS5 server (no-auth and user/pass) relays TCP
 * connections to a local OpenAI-compatible SSE server; the client under test
 * runs through a hand-written Node.js SOCKS-aware fetch (`createSocksFetch`
 * below) injected via the same `ProviderFetch` interface the Electron
 * transport implements. These tests prove the shared client logic
 * (streaming, tool calls, cancellation, error classification, no-fallback)
 * behaves correctly when the transport really tunnels through a SOCKS5
 * proxy - including with username/password auth, which this *test double*
 * supports.
 *
 * They do NOT prove production Electron/Chromium SOCKS support:
 * `session.setProxy()` + `session.fetch()` behaviour (including that
 * Chromium SOCKS is unauthenticated) is verified by the real packaged-app
 * smoke checks (`electron-socks5-*` in `electron/main.ts`, run in CI) and
 * the pool logic itself is unit-tested with a mocked Electron session in
 * `providerSessions.test.ts`.
 */
import { createServer as createHttpServer, IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { createServer as createNetServer, connect as netConnect, Socket, Server as NetServer } from "node:net";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

// ProviderSessions imports the Electron app/session APIs; only its pure
// helpers are exercised here, so stub the module surface.
vi.mock("electron", () => ({
  app: { on: () => undefined },
  session: { fromPartition: () => ({ setProxy: async () => undefined, fetch: async () => new Response("mock") }) }
}));
import { streamChatCompletion, testProviderConnection, ProviderFetch } from "../AiProviderClient";
import { AiProviderConfig, assertProxySupportedByPlatform, isRedactedProxyUrl, parseProxyUrl, redactProxyUrl } from "../types";
import { buildProxyRules, proxyCredentialsOf } from "../../../../electron/ai/ProviderSessions";

// ------------------------------------------------------------------ test utils

class BufferedSocket {
  private buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];

  public constructor(private readonly socket: Socket) {
    socket.on("data", chunk => {
      this.buffer = Buffer.concat([this.buffer, chunk as Buffer]);
      const waiters = this.waiters;
      this.waiters = [];
      for (const wake of waiters) wake();
    });
  }

  public async read(n: number): Promise<Buffer> {
    while (this.buffer.length < n) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return Buffer.from(out);
  }

  public get rest(): Buffer {
    return this.buffer;
  }
}

interface SocksServerHandle {
  port: number;
  connections: number;
  close(): Promise<void>;
}

async function startSocks5Server(auth?: { username: string; password: string }): Promise<SocksServerHandle> {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer(client => {
    connections += 1;
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    void handle(client).catch(() => client.destroy());
  });

  async function handle(client: Socket): Promise<void> {
    const reader = new BufferedSocket(client);
    // Greeting: VER, NMETHODS, METHODS...
    const head = await reader.read(2);
    const methods = await reader.read(head[1]);
    const wantsAuth = methods.includes(0x02);
    const wantsNone = methods.includes(0x00);
    if (auth) {
      if (!wantsAuth) {
        client.write(Buffer.from([0x05, 0xff]));
        client.destroy();
        return;
      }
      client.write(Buffer.from([0x05, 0x02]));
      // Username/password sub-negotiation: VER, ULEN, USER, PLEN, PASS
      await reader.read(1);
      const ulen = (await reader.read(1))[0];
      const user = (await reader.read(ulen)).toString("utf-8");
      const plen = (await reader.read(1))[0];
      const pass = (await reader.read(plen)).toString("utf-8");
      const ok = user === auth.username && pass === auth.password;
      client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
      if (!ok) {
        client.destroy();
        return;
      }
    } else {
      if (!wantsNone && !wantsAuth) {
        client.write(Buffer.from([0x05, 0xff]));
        client.destroy();
        return;
      }
      client.write(Buffer.from([0x05, 0x00]));
    }

    // Request: VER, CMD, RSV, ATYP, ADDR, PORT
    const reqHead = await reader.read(4);
    const cmd = reqHead[1];
    const atyp = reqHead[3];
    let host: string;
    if (atyp === 0x01) {
      const ip = await reader.read(4);
      host = [...ip].join(".");
    } else if (atyp === 0x03) {
      const len = (await reader.read(1))[0];
      host = (await reader.read(len)).toString("utf-8");
    } else {
      client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      client.destroy();
      return;
    }
    const portBytes = await reader.read(2);
    const port = portBytes.readUInt16BE(0);
    if (cmd !== 0x01) {
      client.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      client.destroy();
      return;
    }

    const upstream = netConnect(port, host);
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => {
      client.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      client.destroy();
    });
    upstream.on("connect", () => {
      client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      if (reader.rest.length > 0) upstream.write(reader.rest);
      client.on("data", chunk => upstream.write(chunk as Buffer));
      upstream.on("data", chunk => client.write(chunk as Buffer));
      client.on("end", () => upstream.end());
      upstream.on("end", () => client.end());
    });
  }

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    get connections() {
      return connections;
    },
    close: () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  };
}

/** SOCKS5-aware fetch: the production injection point, over a real socket. */
function createSocksFetch(proxyUrl: string): ProviderFetch {
  const parsed = parseProxyUrl(proxyUrl);
  return async (url, init) => {
    const target = new URL(url);
    const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    const socket = await socksConnect(parsed, target.hostname, targetPort);
    const signal = init?.signal;
    if (signal) {
      if (signal.aborted) {
        socket.destroy();
        throw new DOMException("Aborted", "AbortError");
      }
      signal.addEventListener("abort", () => socket.destroy(), { once: true });
    }
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        {
          createConnection: () => socket,
          host: target.hostname,
          port: targetPort,
          path: target.pathname + target.search,
          method: init?.method ?? "GET",
          headers: init?.headers as Record<string, string> | undefined
        },
        res => {
          const web = Readable.toWeb(res) as unknown as ReadableStream;
          resolve(
            new Response(web, {
              status: res.statusCode ?? 200,
              headers: res.headers as Record<string, string>
            })
          );
        }
      );
      req.on("error", reject);
      if (typeof init?.body === "string" && init.body.length > 0) req.write(init.body);
      req.end();
    });
  };
}

async function socksConnect(
  parsed: ReturnType<typeof parseProxyUrl>,
  targetHost: string,
  targetPort: number
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = netConnect(parsed.port, parsed.host);
    const fail = (message: string) => {
      socket.destroy();
      reject(new Error(`SOCKS5 proxy ${parsed.host}:${parsed.port}: ${message}`));
    };
    const timer = setTimeout(() => fail("connection timed out"), 5000);
    let stage = 0;
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        if (stage === 0) {
          if (buffer.length < 2) return;
          const method = buffer[1];
          buffer = buffer.subarray(2);
          if (method === 0xff) return fail("no acceptable authentication method");
          if (method === 0x02) {
            const user = Buffer.from(parsed.username ?? "", "utf-8");
            const pass = Buffer.from(parsed.password ?? "", "utf-8");
            socket.write(
              Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass])
            );
            stage = 1;
            return;
          }
          if (method !== 0x00) return fail(`unsupported auth method ${method}`);
          stage = 2;
          sendRequest();
        } else if (stage === 1) {
          if (buffer.length < 2) return;
          const status = buffer[1];
          buffer = buffer.subarray(2);
          if (status !== 0x00) return fail("proxy authentication failed");
          stage = 2;
          sendRequest();
        } else if (stage === 2) {
          if (buffer.length < 10) return;
          const rep = buffer[1];
          clearTimeout(timer);
          socket.removeListener("data", onData);
          if (rep !== 0x00) return fail(`CONNECT refused (code ${rep})`);
          // Any pipelined bytes belong to the tunneled stream - hand them back.
          const leftover = buffer.subarray(10);
          if (leftover.length > 0) socket.unshift(leftover);
          resolve(socket);
        }
      } catch (error) {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const sendRequest = () => {
      const ipParts = targetHost.split(".");
      const isIpv4 = ipParts.length === 4 && ipParts.every(p => /^\d+$/.test(p));
      let addressPart: Buffer;
      if (isIpv4) {
        addressPart = Buffer.from([0x01, ...ipParts.map(Number)]);
      } else {
        const encoded = Buffer.from(targetHost, "utf-8");
        addressPart = Buffer.concat([Buffer.from([0x03, encoded.length]), encoded]);
      }
      const portPart = Buffer.alloc(2);
      portPart.writeUInt16BE(targetPort, 0);
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addressPart, portPart]));
    };
    socket.on("data", onData);
    socket.on("error", error => {
      clearTimeout(timer);
      reject(new Error(`SOCKS5 proxy ${parsed.host}:${parsed.port} unreachable: ${error.message}`));
    });
    socket.on("connect", () => {
      const methods = parsed.username !== undefined || parsed.password !== undefined ? [0x00, 0x02] : [0x00];
      socket.write(Buffer.concat([Buffer.from([0x05, methods.length]), Buffer.from(methods)]));
    });
  });
}

interface TargetHandle {
  port: number;
  requests: Array<{ auth?: string; path?: string }>;
  close(): Promise<void>;
}

async function startTargetServer(mode: "text" | "tool" | "hang"): Promise<TargetHandle> {
  const requests: TargetHandle["requests"] = [];
  let pendingChunkTimer: NodeJS.Timeout | null = null;
  const server: HttpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      requests.push({ auth: req.headers["authorization"], path: req.url });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (mode === "tool") {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      id: "call_proxy_1",
                      index: 0,
                      function: { name: "get_project_state", arguments: "{}" }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          })}\n\n`
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      if (mode === "hang") {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hel" }, finish_reason: null }] })}\n\n`);
        pendingChunkTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" }, finish_reason: null }] })}\n\n`);
            res.end("data: [DONE]\n\n");
          }
        }, 2000);
        res.on("close", () => {
          if (pendingChunkTimer) clearTimeout(pendingChunkTimer);
        });
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ready" }, finish_reason: null }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    requests,
    close: () =>
      new Promise<void>(resolve => {
        if (pendingChunkTimer) clearTimeout(pendingChunkTimer);
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

function configFor(targetPort: number, proxyUrl?: string, apiKey = "test-key"): AiProviderConfig {
  return {
    id: "proxy-test",
    name: "Proxy Test",
    baseUrl: `http://127.0.0.1:${targetPort}/v1`,
    model: "proxy-model",
    apiKey,
    proxyUrl,
    timeoutMs: 8000
  };
}

const CHAT = {
  messages: [{ role: "user" as const, content: "hi" }],
  tools: []
};

// ---------------------------------------------------------------------- suites

describe("proxy URL validation", () => {
  it("accepts the socks5://127.0.0.1:20170 example", () => {
    const parsed = parseProxyUrl("socks5://127.0.0.1:20170");
    expect(parsed.mode).toBe("socks5");
    expect(parsed.host).toBe("127.0.0.1");
    expect(parsed.port).toBe(20170);
    expect(parsed.url).toBe("socks5://127.0.0.1:20170");
  });

  it("splits credentials and redacts the password for display", () => {
    const parsed = parseProxyUrl("socks5://alice:s3cret@10.0.0.2:1080");
    expect(parsed.username).toBe("alice");
    expect(parsed.password).toBe("s3cret");
    expect(parsed.url).toBe("socks5://alice@10.0.0.2:1080");
    const redacted = redactProxyUrl("socks5://alice:s3cret@10.0.0.2:1080")!;
    expect(redacted).toBe("socks5://alice:***@10.0.0.2:1080");
    expect(isRedactedProxyUrl(redacted)).toBe(true);
  });

  it("rejects unsupported schemes and malformed URLs", () => {
    expect(() => parseProxyUrl("ftp://127.0.0.1:21")).toThrow(/scheme/);
    expect(() => parseProxyUrl("not a url")).toThrow(/not a valid URL/);
    expect(() => parseProxyUrl("socks5://")).toThrow();
    expect(() => parseProxyUrl("")).toThrow(/required/);
  });

  it("rejects authenticated SOCKS for the desktop platform (Chromium SOCKS is unauthenticated)", () => {
    expect(() => assertProxySupportedByPlatform("socks5://alice:s3cret@127.0.0.1:20170")).toThrow(
      /SOCKS proxy authentication is not supported/
    );
    expect(() => assertProxySupportedByPlatform("socks4://alice@127.0.0.1:1080")).toThrow(/not supported/);
    // The documented example (no auth) and credentialed HTTP proxies pass.
    expect(() => assertProxySupportedByPlatform("socks5://127.0.0.1:20170")).not.toThrow();
    expect(() => assertProxySupportedByPlatform("http://alice:s3cret@proxy.local:8080")).not.toThrow();
    expect(() => assertProxySupportedByPlatform(undefined)).not.toThrow();
  });

  it("rejects redacted passwords reaching the network layer", () => {
    expect(() => assertProxySupportedByPlatform("http://alice:***@proxy.local:8080")).toThrow(/redacted password/);
  });

  it("builds Chromium proxy rules without credentials", () => {
    expect(buildProxyRules("socks5://127.0.0.1:20170")).toBe("socks5://127.0.0.1:20170");
    expect(buildProxyRules("http://user:pass@proxy.local:8080")).toBe("http://proxy.local:8080");
    // Chromium SOCKS is unauthenticated: SOCKS credentials are unusable and
    // reported as such (the pool rejects authenticated SOCKS outright).
    expect(proxyCredentialsOf({ id: "x", name: "x", baseUrl: "http://x", model: "m", proxyUrl: "socks5://u:p@h:9" }))
      .toBeNull();
    expect(proxyCredentialsOf({ id: "x", name: "x", baseUrl: "http://x", model: "m", proxyUrl: "http://u:p@h:9" }))
      .toEqual({ host: "h", port: 9, username: "u", password: "p" });
    expect(proxyCredentialsOf({ id: "x", name: "x", baseUrl: "http://x", model: "m" })).toBeNull();
  });
});

describe("generic injectable SOCKS5 transport (Node test double, NOT Electron/Chromium)", () => {
  let socks: SocksServerHandle | null = null;
  let target: TargetHandle | null = null;

  afterEach(async () => {
    await socks?.close();
    await target?.close();
    socks = null;
    target = null;
  });

  it("streams SSE text through the proxy", async () => {
    socks = await startSocks5Server();
    target = await startTargetServer("text");
    const proxyUrl = `socks5://127.0.0.1:${socks.port}`;
    const events = [];
    for await (const event of streamChatCompletion(
      configFor(target.port, proxyUrl),
      CHAT,
      undefined,
      createSocksFetch(proxyUrl)
    )) {
      events.push(event);
    }
    expect(events).toContainEqual({ type: "text-delta", delta: "ready" });
    expect(events.some(e => e.type === "done")).toBe(true);
    expect(socks.connections).toBeGreaterThan(0);
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0].auth).toBe("Bearer test-key");
  });

  it("streams tool calls through the proxy", async () => {
    socks = await startSocks5Server();
    target = await startTargetServer("tool");
    const proxyUrl = `socks5://127.0.0.1:${socks.port}`;
    const events = [];
    for await (const event of streamChatCompletion(
      configFor(target.port, proxyUrl),
      CHAT,
      undefined,
      createSocksFetch(proxyUrl)
    )) {
      events.push(event);
    }
    const toolEvent = events.find(e => e.type === "tool-calls");
    expect(toolEvent).toBeDefined();
    if (toolEvent?.type === "tool-calls") {
      expect(toolEvent.calls[0].name).toBe("get_project_state");
    }
    expect(target.requests).toHaveLength(1);
  });

  it("connection tests use the configured proxy", async () => {
    socks = await startSocks5Server();
    target = await startTargetServer("text");
    const proxyUrl = `socks5://127.0.0.1:${socks.port}`;
    const result = await testProviderConnection(configFor(target.port, proxyUrl), undefined, createSocksFetch(proxyUrl));
    expect(result.ok).toBe(true);
    expect(result.reply).toContain("ready");
    expect(target.requests).toHaveLength(1);
  });

  it("cancellation works through the proxy", async () => {
    socks = await startSocks5Server();
    target = await startTargetServer("hang");
    const proxyUrl = `socks5://127.0.0.1:${socks.port}`;
    const abort = new AbortController();
    const collected: string[] = [];
    let errorMessage: string | null = null;
    const drain = (async () => {
      for await (const event of streamChatCompletion(
        configFor(target.port, proxyUrl),
        CHAT,
        abort.signal,
        createSocksFetch(proxyUrl)
      )) {
        if (event.type === "text-delta") {
          collected.push(event.delta);
          abort.abort();
        }
        if (event.type === "error") errorMessage = event.message;
      }
    })();
    await Promise.race([drain, new Promise(resolve => setTimeout(resolve, 4000))]);
    expect(collected.join("")).toContain("hel");
    // Either a cancelled error or clean termination - never the second chunk.
    expect(errorMessage === null || /cancel/i.test(errorMessage)).toBe(true);
    expect(collected.join("")).not.toContain("lo");
  });

  it("an unavailable proxy errors usefully and never falls back to a direct connection", async () => {
    target = await startTargetServer("text");
    // Reserve-then-release a port so nothing is listening there.
    const probe = await startSocks5Server();
    const deadPort = probe.port;
    await probe.close();
    const proxyUrl = `socks5://127.0.0.1:${deadPort}`;
    const events = [];
    for await (const event of streamChatCompletion(
      configFor(target.port, proxyUrl),
      CHAT,
      undefined,
      createSocksFetch(proxyUrl)
    )) {
      events.push(event);
    }
    const errorEvent = events.find(e => e.type === "error");
    expect(errorEvent).toBeDefined();
    if (errorEvent?.type === "error") {
      expect(errorEvent.message).toContain(`socks5://127.0.0.1:${deadPort}`);
      expect(/proxy/i.test(errorEvent.message)).toBe(true);
    }
    // Crucially: the target never saw a direct request.
    expect(target.requests).toHaveLength(0);
  });

  it("authenticated SOCKS5 works through the generic test transport (production Electron rejects this - see platform validation)", async () => {
    socks = await startSocks5Server({ username: "alice", password: "s3cret" });
    target = await startTargetServer("text");
    const okUrl = `socks5://alice:s3cret@127.0.0.1:${socks.port}`;
    const result = await testProviderConnection(configFor(target.port, okUrl), undefined, createSocksFetch(okUrl));
    expect(result.ok).toBe(true);

    const badUrl = `socks5://alice:wrong@127.0.0.1:${socks.port}`;
    const bad = await testProviderConnection(configFor(target.port, badUrl), undefined, createSocksFetch(badUrl));
    expect(bad.ok).toBe(false);
    expect(bad.message).not.toContain("s3cret");
    expect(bad.message).not.toContain("wrong");
  });

  it("two providers use different proxies without interfering", async () => {
    const proxyA = await startSocks5Server();
    const proxyB = await startSocks5Server();
    socks = proxyA;
    const targetA = await startTargetServer("text");
    const targetB = await startTargetServer("text");
    const urlA = `socks5://127.0.0.1:${proxyA.port}`;
    const urlB = `socks5://127.0.0.1:${proxyB.port}`;
    try {
      const resultA = await testProviderConnection(
        configFor(targetA.port, urlA, "key-A"),
        undefined,
        createSocksFetch(urlA)
      );
      const resultB = await testProviderConnection(
        configFor(targetB.port, urlB, "key-B"),
        undefined,
        createSocksFetch(urlB)
      );
      expect(resultA.ok).toBe(true);
      expect(resultB.ok).toBe(true);
      expect(targetA.requests.map(r => r.auth)).toEqual(["Bearer key-A"]);
      expect(targetB.requests.map(r => r.auth)).toEqual(["Bearer key-B"]);
      expect(proxyA.connections).toBeGreaterThan(0);
      expect(proxyB.connections).toBeGreaterThan(0);
    } finally {
      await proxyB.close();
      await targetA.close();
      await targetB.close();
    }
  });

  it("a proxied provider whose proxy is down does not leak traffic to the direct server", async () => {
    // Provider A (direct) works; provider B (dead proxy) must fail without
    // its request ever reaching the same target directly.
    target = await startTargetServer("text");
    const direct = await testProviderConnection(configFor(target.port, undefined, "direct-key"), undefined, undefined);
    expect(direct.ok).toBe(true);
    expect(target.requests).toHaveLength(1);

    const dead = await startSocks5Server();
    const deadUrl = `socks5://127.0.0.1:${dead.port}`;
    await dead.close();
    const events = [];
    for await (const event of streamChatCompletion(
      configFor(target.port, deadUrl, "proxied-key"),
      CHAT,
      undefined,
      createSocksFetch(deadUrl)
    )) {
      events.push(event);
    }
    expect(events.some(e => e.type === "error")).toBe(true);
    expect(target.requests).toHaveLength(1); // unchanged - no direct fallback
  });
});
