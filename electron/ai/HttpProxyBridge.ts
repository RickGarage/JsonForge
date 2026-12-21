/**
 * Local HTTP-proxy authentication bridge (Electron main process only).
 *
 * Why this exists: Chromium/Electron cannot authenticate `session.fetch()`
 * requests to an HTTP(S) proxy. Credentials embedded in `setProxy()` rules
 * are rejected, and Electron's app-level `login` event - the documented
 * mechanism - does not service auth challenges for main-process
 * `session.fetch()` calls (verified by the packaged-app smoke checks:
 * the proxy issues 407, no login handler ever answers). SOCKS proxies are
 * unaffected (Chromium SOCKS is unauthenticated, which we support natively).
 *
 * The bridge is a tiny per-provider forward proxy listening on
 * 127.0.0.1 (ephemeral port). Chromium is pointed at the bridge with plain
 * `http://127.0.0.1:<port>` rules; the bridge forwards every request to the
 * real authenticated upstream proxy, injecting `Proxy-Authorization` from
 * main-process memory. It handles both absolute-form requests (http://
 * targets) and CONNECT tunnels (https:// targets). Credentials never leave
 * the main process, are never logged, and each provider's bridge is
 * isolated to its own upstream endpoint + credential pair (the pool
 * additionally rejects two providers sharing one endpoint with different
 * credentials, so bridges can never be confused).
 *
 * Lifecycle: created lazily by `ProviderSessionPool` when a provider's
 * HTTP(S) proxy has credentials; closed on configuration change,
 * invalidation and pool disposal.
 */
import { createServer as createHttpServer, IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { connect as netConnect, Socket } from "node:net";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

export interface UpstreamHttpProxy {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface HttpAuthBridge {
  /** Loopback proxy URL to hand to `session.setProxy()` (no credentials). */
  proxyUrl: string;
  port: number;
  close(): Promise<void>;
}

function authHeader(upstream: UpstreamHttpProxy): string | null {
  if (upstream.username === undefined && upstream.password === undefined) return null;
  return `Basic ${Buffer.from(`${upstream.username ?? ""}:${upstream.password ?? ""}`, "utf-8").toString("base64")}`;
}

export async function startHttpAuthBridge(upstream: UpstreamHttpProxy): Promise<HttpAuthBridge> {
  const authorization = authHeader(upstream);
  const sockets = new Set<Socket>();

  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };

  const server: HttpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    // Absolute-form: the request line carries the full target URL.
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
    if (authorization) headers["proxy-authorization"] = authorization;

    const upstreamReq = httpRequest(
      {
        host: upstream.host,
        port: upstream.port,
        // Forward-proxy request line: absolute URI.
        path: target.toString(),
        method: req.method ?? "GET",
        headers
      },
      upstreamRes => {
        // Pipe verbatim (including a 407 if the upstream rejects our
        // credentials - the client then fails as an auth/proxy error).
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstreamReq.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "Content-Length": "0" });
      res.end();
    });
    req.pipe(upstreamReq);
  });

  // CONNECT tunnels (https:// targets): negotiate with the upstream proxy,
  // then splice the byte streams.
  server.on("connect", (req: IncomingMessage, clientSocket: Socket) => {
    track(clientSocket);
    const target = req.url ?? "";
    const upstreamSocket = netConnect(upstream.port, upstream.host);
    track(upstreamSocket);
    let buffer = Buffer.alloc(0);
    let settled = false;

    const fail = () => {
      if (settled) return;
      settled = true;
      try {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      } catch {
        /* client already gone */
      }
      clientSocket.destroy();
      upstreamSocket.destroy();
    };

    upstreamSocket.on("error", fail);
    upstreamSocket.on("connect", () => {
      const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
      if (authorization) lines.push(`Proxy-Authorization: ${authorization}`);
      lines.push("", "");
      upstreamSocket.write(lines.join("\r\n"));
    });
    upstreamSocket.on("data", (chunk: Buffer) => {
      if (settled) {
        clientSocket.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const headEnd = buffer.indexOf("\r\n\r\n");
      if (headEnd === -1) return;
      const head = buffer.subarray(0, headEnd).toString("latin1");
      const statusLine = head.split("\r\n")[0] ?? "";
      settled = true;
      if (!/^HTTP\/1\.[01] 200\b/.test(statusLine)) {
        fail();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const rest = buffer.subarray(headEnd + 4);
      if (rest.length > 0) clientSocket.write(rest);
      buffer = Buffer.alloc(0);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    clientSocket.on("error", () => upstreamSocket.destroy());
    upstreamSocket.on("end", () => clientSocket.end());
    clientSocket.on("end", () => upstreamSocket.end());
  });

  server.on("connection", track);

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });

  return {
    proxyUrl: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

