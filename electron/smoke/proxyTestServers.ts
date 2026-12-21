/**
 * Test-double servers for the packaged-app proxy smoke checks.
 *
 * These run ONLY inside the `--smoke-test` path of the Electron main process
 * (see `SmokeRunner` in `../main.ts`). They let CI prove that the REAL
 * Chromium networking stack (`session.setProxy()` + `session.fetch()`)
 * honours per-provider proxy configuration end to end:
 *
 * - `startSocks5TestServer` — a minimal RFC 1928 no-auth SOCKS5 server that
 *   counts client connections, so a check can prove traffic really went
 *   through the proxy (and only through it).
 * - `startHttpProxyTestServer` — an HTTP proxy (absolute-form + CONNECT)
 *   that demands Basic authentication (407 + `Proxy-Authenticate`), so a
 *   check can prove Electron's `login` handler answers with the right
 *   provider's credentials.
 * - `startProxyTargetServer` — a local OpenAI-compatible SSE endpoint with
 *   text / tool-call / hang modes that records every request it receives,
 *   so "zero direct requests" is directly observable.
 *
 * Nothing here is reachable from the normal app: the servers bind to
 * 127.0.0.1 on ephemeral ports (the SOCKS server prefers the exact example
 * port 20170 for fidelity with the documented configuration) and are closed
 * when the smoke run finishes.
 */
import { createServer as createHttpServer, IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { createServer as createNetServer, connect as netConnect, Socket, Server as NetServer } from "node:net";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

// ---------------------------------------------------------------------------
// Shared little helpers
// ---------------------------------------------------------------------------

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

function listenOn(server: HttpServer | NetServer, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address() as AddressInfo;
      resolve(address.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

// ---------------------------------------------------------------------------
// SOCKS5 test server (no-auth, CONNECT only)
// ---------------------------------------------------------------------------

export interface Socks5TestServer {
  /** `socks5://127.0.0.1:<port>` proxy URL for this server. */
  proxyUrl: string;
  port: number;
  /** Number of client connections accepted. */
  connections: number;
  close(): Promise<void>;
}

export async function startSocks5TestServer(preferredPort?: number): Promise<Socks5TestServer> {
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
    // Greeting: VER, NMETHODS, METHODS... - this server is no-auth only.
    const head = await reader.read(2);
    const methods = await reader.read(head[1]);
    if (!methods.includes(0x00)) {
      client.write(Buffer.from([0x05, 0xff])); // no acceptable methods
      client.destroy();
      return;
    }
    client.write(Buffer.from([0x05, 0x00]));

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
      try {
        client.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      } catch {
        /* client already gone */
      }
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

  let port: number;
  try {
    port = await listenOn(server, preferredPort ?? 0);
  } catch (error) {
    if (preferredPort && (error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      port = await listenOn(server, 0);
    } else {
      throw error;
    }
  }
  return {
    proxyUrl: `socks5://127.0.0.1:${port}`,
    port,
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

// ---------------------------------------------------------------------------
// HTTP proxy test server (Basic auth required)
// ---------------------------------------------------------------------------

export interface HttpProxyTestServer {
  proxyUrl: string;
  port: number;
  /** Total requests presented to the proxy. */
  requests: number;
  /** Requests that carried the expected credentials. */
  authedRequests: number;
  /** 407 challenges issued. */
  challenges: number;
  close(): Promise<void>;
}

function expectedAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf-8").toString("base64")}`;
}

export async function startHttpProxyTestServer(credentials: {
  username: string;
  password: string;
}): Promise<HttpProxyTestServer> {
  const expected = expectedAuthHeader(credentials.username, credentials.password);
  let requests = 0;
  let authedRequests = 0;
  let challenges = 0;
  const sockets = new Set<Socket>();

  const isAuthed = (req: IncomingMessage): boolean => req.headers["proxy-authorization"] === expected;

  const challenge = (res: ServerResponse): void => {
    challenges += 1;
    res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="jsonforge-proxy"', "Content-Length": "0" });
    res.end();
  };

  const server: HttpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    requests += 1;
    if (!isAuthed(req)) {
      challenge(res);
      return;
    }
    authedRequests += 1;
    // Absolute-form request target: http://host/path
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400, { "Content-Length": "0" });
      res.end();
      return;
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (key === "proxy-authorization" || key === "proxy-connection") continue;
      if (typeof value === "string") headers[key] = value;
    }
    const upstream = httpRequest(
      {
        host: target.hostname,
        port: Number(target.port || 80),
        path: target.pathname + target.search,
        method: req.method ?? "GET",
        headers
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "Content-Length": "0" });
      res.end();
    });
    req.pipe(upstream);
  });

  server.on("connect", (req: IncomingMessage, clientSocket: Socket) => {
    requests += 1;
    sockets.add(clientSocket);
    clientSocket.on("close", () => sockets.delete(clientSocket));
    if (!isAuthed(req)) {
      challenges += 1;
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="jsonforge-proxy"\r\nContent-Length: 0\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    authedRequests += 1;
    const [host, portText] = (req.url ?? "").split(":");
    const upstream = netConnect(Number(portText || 443), host);
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => clientSocket.destroy());
    upstream.on("connect", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
  });

  const port = await listenOn(server, 0);
  return {
    proxyUrl: `http://${credentials.username}:${credentials.password}@127.0.0.1:${port}`,
    port,
    get requests() {
      return requests;
    },
    get authedRequests() {
      return authedRequests;
    },
    get challenges() {
      return challenges;
    },
    close: () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

// ---------------------------------------------------------------------------
// OpenAI-compatible SSE target for proxy checks
// ---------------------------------------------------------------------------

export type ProxyTargetMode = "text" | "tool" | "hang" | "tokenrouter-throttle";

export interface ProxyTargetServer {
  baseUrl: string;
  mode: ProxyTargetMode;
  requests: Array<{ path?: string; hasAuth: boolean; authorization?: string }>;
  close(): Promise<void>;
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export async function startProxyTargetServer(): Promise<ProxyTargetServer> {
  const requests: ProxyTargetServer["requests"] = [];
  let hangTimer: NodeJS.Timeout | null = null;
  let throttleHits = 0;
  const handle: ProxyTargetServer = {
    baseUrl: "",
    mode: "text",
    requests,
    close: () => Promise.resolve()
  };

  const server: HttpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      requests.push({
        path: req.url,
        hasAuth: typeof req.headers["authorization"] === "string",
        authorization: typeof req.headers["authorization"] === "string" ? req.headers["authorization"] : undefined
      });
      // TokenRouter-shaped behaviour: the first request is throttled with a
      // Retry-After; later requests stream SSE text plus a usage chunk.
      if (handle.mode === "tokenrouter-throttle" && throttleHits++ === 0) {
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "1" });
        res.end(JSON.stringify({ error: { message: "Rate limit exceeded", code: "rate_limit_exceeded" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      if (handle.mode === "tokenrouter-throttle") {
        res.write(sse({ choices: [{ delta: { content: "ready" }, finish_reason: null }] }));
        res.write(sse({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } }));
        res.end("data: [DONE]\n\n");
        return;
      }
      if (handle.mode === "tool") {
        res.write(
          sse({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { id: "call_proxy_1", index: 0, function: { name: "get_project_state", arguments: "{}" } }
                  ]
                },
                finish_reason: null
              }
            ]
          })
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      if (handle.mode === "hang") {
        res.write(sse({ choices: [{ delta: { content: "hel" }, finish_reason: null }] }));
        hangTimer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write(sse({ choices: [{ delta: { content: "lo" }, finish_reason: null }] }));
            res.end("data: [DONE]\n\n");
          }
        }, 3000);
        res.on("close", () => {
          if (hangTimer) clearTimeout(hangTimer);
        });
        return;
      }
      res.write(sse({ choices: [{ delta: { content: "ready" }, finish_reason: null }] }));
      res.end("data: [DONE]\n\n");
    });
  });

  const port = await listenOn(server, 0);
  handle.baseUrl = `http://127.0.0.1:${port}/v1`;
  handle.close = () =>
    new Promise<void>(resolve => {
      if (hangTimer) clearTimeout(hangTimer);
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return handle;
}
