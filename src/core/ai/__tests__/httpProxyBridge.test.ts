/**
 * HttpProxyBridge behaviour: a loopback forward proxy that injects
 * Proxy-Authorization towards an authenticated upstream HTTP proxy.
 *
 * Tested here with plain Node HTTP/raw sockets against the same test
 * servers the packaged smoke run uses (`electron/smoke/proxyTestServers`):
 * absolute-form forwarding (http:// targets), CONNECT tunnelling
 * (https:// targets), upstream credential rejection, and that no upstream
 * password ever appears in client-visible output. The Chromium side
 * (session.setProxy pointing at the bridge) is covered by the packaged
 * `electron-http-proxy-*` smoke checks.
 */
import { connect as netConnect, Socket } from "node:net";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { startHttpAuthBridge } from "../../../../electron/ai/HttpProxyBridge";
import type { HttpAuthBridge } from "../../../../electron/ai/HttpProxyBridge";
import { startHttpProxyTestServer, startProxyTargetServer } from "../../../../electron/smoke/proxyTestServers";
import type { HttpProxyTestServer, ProxyTargetServer } from "../../../../electron/smoke/proxyTestServers";

let upstream: HttpProxyTestServer | null = null;
let target: ProxyTargetServer | null = null;
let bridge: HttpAuthBridge | null = null;

afterEach(async () => {
  await bridge?.close().catch(() => undefined);
  await upstream?.close().catch(() => undefined);
  await target?.close().catch(() => undefined);
  bridge = null;
  upstream = null;
  target = null;
});

async function setupBridge(password = "s3cret") {
  upstream = await startHttpProxyTestServer({ username: "alice", password: "s3cret" });
  target = await startProxyTargetServer();
  bridge = await startHttpAuthBridge({ host: "127.0.0.1", port: upstream.port, username: "alice", password });
  return { upstream: upstream!, target: target!, bridge: bridge! };
}

function targetUrl(t: ProxyTargetServer): string {
  return `${t.baseUrl.replace(/\/v1$/, "")}/v1/chat/completions`;
}

/** Absolute-form request through the bridge (as Chromium sends for http://). */
function absoluteFormRequest(bridgePort: number, fullUrl: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: bridgePort, path: fullUrl, method: "POST", headers: { "content-type": "application/json" } },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(chunk as Buffer));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
      }
    );
    req.on("error", reject);
    req.end("{}");
  });
}

async function connectResponse(bridgePort: number, authority: string): Promise<{ socket: Socket; head: string }> {
  const socket = netConnect(bridgePort, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  const head = await new Promise<string>((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx !== -1) {
        socket.off("data", onData);
        const rest = buf.subarray(idx + 4);
        if (rest.length > 0) socket.unshift(rest);
        resolve(buf.subarray(0, idx).toString("latin1"));
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
    setTimeout(() => reject(new Error("CONNECT response timed out")), 5000);
  });
  return { socket, head };
}

describe("HttpProxyBridge", () => {
  it("forwards absolute-form requests with injected Proxy-Authorization", async () => {
    const { upstream, target, bridge } = await setupBridge();
    const res = await absoluteFormRequest(bridge.port, targetUrl(target));
    expect(res.status).toBe(200);
    expect(res.body).toContain("data:");
    expect(res.body).toContain("ready");
    expect(upstream.authedRequests).toBeGreaterThanOrEqual(1);
    expect(target.requests).toHaveLength(1);
  });

  it("tunnels CONNECT (https-style) and splices bytes both ways", async () => {
    const { target, bridge, upstream } = await setupBridge();
    const authority = target.baseUrl.replace("http://", "").replace("/v1", "");
    const { socket, head } = await connectResponse(bridge.port, authority);
    expect(head).toMatch(/^HTTP\/1\.[01] 200/);
    expect(upstream.authedRequests).toBeGreaterThanOrEqual(1);

    const body = await new Promise<string>((resolve, reject) => {
      let buf = "";
      socket.on("data", chunk => {
        buf += (chunk as Buffer).toString("utf-8");
        if (buf.includes("[DONE]")) {
          socket.destroy();
          resolve(buf);
        }
      });
      socket.once("error", reject);
      setTimeout(() => reject(new Error("tunneled response timed out")), 5000);
      socket.write("POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
    });
    expect(body).toContain("ready");
    socket.destroy();
  });

  it("surfaces upstream credential rejection without leaking passwords", async () => {
    const { target, bridge } = await setupBridge("wrongpass");
    const res = await absoluteFormRequest(bridge.port, targetUrl(target));
    // Upstream 407 is piped back to the client verbatim.
    expect(res.status).toBe(407);
    expect(res.body).not.toContain("s3cret");
    expect(res.body).not.toContain("wrongpass");
    expect(target.requests).toHaveLength(0);
  });

  it("exposes only a credential-free loopback proxy URL", async () => {
    const { bridge } = await setupBridge();
    expect(bridge.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(bridge.proxyUrl).not.toContain("alice");
    expect(bridge.proxyUrl).not.toContain("s3cret");
  });
});
