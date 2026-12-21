/**
 * ProviderSessionPool logic against a mocked Electron session surface.
 *
 * The mock records every `setProxy` / `closeAllConnections` / `fetch` call
 * and lets each test control when `setProxy()` settles, proving:
 * - `getFetch()` is async and never hands out a fetch before the proxy is
 *   configured (a setProxy failure rejects with NO request issued);
 * - configuration changes are serialised per provider and close pooled
 *   connections, and stale fetch functions refuse to run;
 * - authenticated SOCKS is rejected up front (Chromium SOCKS is
 *   unauthenticated) while bare `socks5://127.0.0.1:20170` applies verbatim;
 * - HTTP proxy credentials are answered by the app-level `login` handler
 *   matched by endpoint, and two providers sharing an endpoint with
 *   different credentials are rejected instead of risking mixed-up secrets.
 *
 * Real Chromium behaviour (`session.fetch` actually tunnelling) is covered
 * separately by the packaged-app smoke checks (`electron-socks5-*` /
 * `electron-http-proxy-*` in `electron/main.ts`, run in CI).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeSetProxyConfig {
  proxyRules?: string;
  proxyBypassRules?: string;
}

class FakeSession {
  public readonly setProxyCalls: FakeSetProxyConfig[] = [];
  public closeAllConnectionsCalls = 0;
  public readonly fetchCalls: string[] = [];
  public setProxyImpl: (config: FakeSetProxyConfig) => Promise<void> = async () => undefined;
  public maxConcurrentSetProxy = 0;
  private activeSetProxy = 0;

  public constructor(public readonly partition: string) {}

  public async setProxy(config: FakeSetProxyConfig): Promise<void> {
    this.setProxyCalls.push(config);
    this.activeSetProxy += 1;
    this.maxConcurrentSetProxy = Math.max(this.maxConcurrentSetProxy, this.activeSetProxy);
    try {
      await this.setProxyImpl(config);
    } finally {
      this.activeSetProxy -= 1;
    }
  }

  public closeAllConnections(): void {
    this.closeAllConnectionsCalls += 1;
  }

  public async fetch(url: string): Promise<Response> {
    this.fetchCalls.push(url);
    return new Response("ok", { status: 200 });
  }
}

type LoginHandler = (
  event: { preventDefault: () => void },
  webContents: unknown,
  details: unknown,
  authInfo: { isProxy: boolean; host: string; port: number },
  callback: (username?: string, password?: string) => void
) => void;

const fakeElectron = vi.hoisted(() => ({
  byPartition: new Map<string, unknown>(),
  loginHandlers: [] as unknown[]
}));

vi.mock("electron", () => ({
  app: {
    on: (_event: string, handler: unknown) => {
      fakeElectron.loginHandlers.push(handler);
    }
  },
  session: {
    fromPartition: (partition: string) => fakeElectron.byPartition.get(partition)
  }
}));

import { ProviderSessionPool } from "../../../../electron/ai/ProviderSessions";
import type { AiProviderConfig } from "../types";

function fakeFor(partition: string): FakeSession {
  return fakeElectron.byPartition.get(partition) as FakeSession;
}

function sessionFor(providerId: string): FakeSession {
  return fakeFor(`ai-provider-${providerId}`);
}

function cfg(id: string, proxyUrl?: string): AiProviderConfig {
  return { id, name: id, baseUrl: "http://127.0.0.1:9/v1", model: "m", apiKey: "k", proxyUrl };
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (e: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  fakeElectron.byPartition.clear();
  fakeElectron.loginHandlers.length = 0;
});

// ---------------------------------------------------------------------------

describe("ProviderSessionPool async configuration", () => {
  it("does not hand out a fetch until setProxy() has resolved", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    const gate = deferred();
    ses.setProxyImpl = () => gate.promise;

    const pool = new ProviderSessionPool();
    let resolved = false;
    const pending = pool.getFetch(cfg("p1", "socks5://127.0.0.1:20170")).then(fetchFn => {
      resolved = true;
      return fetchFn;
    });
    await tick();
    await tick();
    expect(resolved).toBe(false);
    expect(ses.fetchCalls).toHaveLength(0);

    gate.resolve();
    const fetchFn = await pending;
    expect(resolved).toBe(true);
    await fetchFn("http://127.0.0.1:9/v1/chat/completions", { method: "POST" });
    expect(ses.fetchCalls).toHaveLength(1);
  });

  it("applies the exact example socks5://127.0.0.1:20170 and closes pooled connections", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    const pool = new ProviderSessionPool();
    await pool.getFetch(cfg("p1", "socks5://127.0.0.1:20170"));
    expect(ses.setProxyCalls).toEqual([{ proxyRules: "socks5://127.0.0.1:20170", proxyBypassRules: "<-loopback>" }]);
    expect(ses.closeAllConnectionsCalls).toBe(1);
  });

  it("rejects when setProxy fails - no fetch handed out, password scrubbed from the error", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    ses.setProxyImpl = async () => {
      throw new Error("ERR_INVALID_CONFIG4648 for http://alice:s3cret@proxy.local:8080");
    };
    const pool = new ProviderSessionPool();
    const error = (await pool.getFetch(cfg("p1", "http://alice:s3cret@proxy.local:8080")).catch(e => e)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("Could not configure the proxy");
    expect(error.message).toContain("http://alice:***@proxy.local:8080");
    expect(error.message).not.toContain("s3cret");
    expect(error.message).toContain("No request was sent");
    expect(ses.fetchCalls).toHaveLength(0);
  });

  it("routes credentialed HTTP proxies via a loopback bridge rule (no userinfo/password in Chromium rules)", async () => {
    const sesHttp = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", sesHttp);
    const pool = new ProviderSessionPool();
    await pool.getFetch(cfg("p1", "http://alice:p%40ss@proxy.local:8080"));
    expect(sesHttp.setProxyCalls).toHaveLength(1);
    const rules = sesHttp.setProxyCalls[0].proxyRules ?? "";
    expect(rules).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(rules).not.toContain("alice");
    expect(rules).not.toContain("p%40ss");
    expect(sesHttp.setProxyCalls[0].proxyBypassRules).toBe("<-loopback>");
    pool.dispose();
  });

  it("explicit direct mode configures direct:// (and only then)", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    const pool = new ProviderSessionPool();
    await pool.getFetch(cfg("p1"));
    expect(ses.setProxyCalls).toEqual([{ proxyRules: "direct://" }]);
  });

  it("rejects authenticated SOCKS before touching any session", async () => {
    const pool = new ProviderSessionPool();
    await expect(pool.getFetch(cfg("p1", "socks5://alice:s3cret@127.0.0.1:20170"))).rejects.toThrow(
      /SOCKS proxy authentication is not supported/
    );
    expect(fakeElectron.byPartition.size).toBe(0);
  });
});

describe("ProviderSessionPool serialisation and staleness", () => {
  it("applies setProxy once for concurrent same-config callers", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    const pool = new ProviderSessionPool();
    const [a, b] = await Promise.all([
      pool.getFetch(cfg("p1", "socks5://127.0.0.1:20170")),
      pool.getFetch(cfg("p1", "socks5://127.0.0.1:20170"))
    ]);
    expect(ses.setProxyCalls).toHaveLength(1);
    expect(a).toBe(b);
  });

  it("serialises concurrent config changes and refuses stale fetch functions", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    const gate = deferred();
    ses.setProxyImpl = () => gate.promise;
    const pool = new ProviderSessionPool();

    const first = pool.getFetch(cfg("p1", "socks5://127.0.0.1:20001"));
    const second = pool.getFetch(cfg("p1", "socks5://127.0.0.1:20002"));
    await tick();
    expect(ses.maxConcurrentSetProxy).toBe(1);

    ses.setProxyImpl = async () => undefined;
    gate.resolve();
    const [fetchA, fetchB] = await Promise.all([first, second]);
    expect(ses.maxConcurrentSetProxy).toBe(1);
    expect(ses.setProxyCalls.map(c => c.proxyRules)).toEqual(["socks5://127.0.0.1:20001", "socks5://127.0.0.1:20002"]);
    expect(ses.closeAllConnectionsCalls).toBe(2);

    // The fetch bound to the superseded signature refuses to run.
    await expect(fetchA("http://127.0.0.1:9/v1/chat/completions")).rejects.toThrow(/changed while a request was starting/);
    await fetchB("http://127.0.0.1:9/v1/chat/completions");
    expect(ses.fetchCalls).toHaveLength(1);
  });

  it("re-applies configuration after invalidate()", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    const pool = new ProviderSessionPool();
    await pool.getFetch(cfg("p1", "socks5://127.0.0.1:20170"));
    pool.invalidate("p1");
    expect(ses.closeAllConnectionsCalls).toBeGreaterThanOrEqual(2); // apply + invalidate
    await pool.getFetch(cfg("p1", "socks5://127.0.0.1:20170"));
    expect(ses.setProxyCalls).toHaveLength(2);
  });

  it("keeps providers on independent sessions", async () => {
    const sesA = new FakeSession("ai-provider-a");
    const sesB = new FakeSession("ai-provider-b");
    fakeElectron.byPartition.set("ai-provider-a", sesA);
    fakeElectron.byPartition.set("ai-provider-b", sesB);
    const pool = new ProviderSessionPool();
    await pool.getFetch(cfg("a", "socks5://127.0.0.1:20001"));
    await pool.getFetch(cfg("b", "socks5://127.0.0.1:20002"));
    expect(sesA.setProxyCalls).toEqual([{ proxyRules: "socks5://127.0.0.1:20001", proxyBypassRules: "<-loopback>" }]);
    expect(sesB.setProxyCalls).toEqual([{ proxyRules: "socks5://127.0.0.1:20002", proxyBypassRules: "<-loopback>" }]);
    expect(sessionFor("a")).toBe(sesA);
    expect(sessionFor("b")).toBe(sesB);
  });
});

describe("ProviderSessionPool HTTP proxy credentials", () => {
  it("answers login challenges with the matching provider's credentials only", async () => {
    const ses = new FakeSession("ai-provider-p1");
    fakeElectron.byPartition.set("ai-provider-p1", ses);
    const pool = new ProviderSessionPool();
    await pool.getFetch(cfg("p1", "http://alice:s3cret@proxy.local:8080"));

    expect(fakeElectron.loginHandlers).toHaveLength(1);
    const handler = fakeElectron.loginHandlers[0] as LoginHandler;

    const calls: Array<{ user?: string; pass?: string }> = [];
    let prevented = 0;
    handler(
      { preventDefault: () => prevented++ },
      null,
      null,
      { isProxy: true, host: "proxy.local", port: 8080 },
      (user, pass) => calls.push({ user, pass })
    );
    expect(prevented).toBe(1);
    expect(calls).toEqual([{ user: "alice", pass: "s3cret" }]);

    // Different endpoint or non-proxy challenge: no answer.
    handler(
      { preventDefault: () => prevented++ },
      null,
      null,
      { isProxy: true, host: "other.local", port: 3128 },
      (user, pass) => calls.push({ user, pass })
    );
    handler(
      { preventDefault: () => prevented++ },
      null,
      null,
      { isProxy: false, host: "proxy.local", port: 8080 },
      (user, pass) => calls.push({ user, pass })
    );
    expect(prevented).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it("rejects a second provider sharing the endpoint with different credentials", async () => {
    const sesA = new FakeSession("ai-provider-a");
    const sesB = new FakeSession("ai-provider-b");
    fakeElectron.byPartition.set("ai-provider-a", sesA);
    fakeElectron.byPartition.set("ai-provider-b", sesB);
    const pool = new ProviderSessionPool();
    await pool.getFetch(cfg("a", "http://alice:s3cret@proxy.local:8080"));

    const error = (await pool.getFetch(cfg("b", "http://bob:hunter2@proxy.local:8080")).catch(e => e)) as Error;
    expect(error.message).toContain("different credentials");
    expect(error.message).not.toContain("hunter2");
    expect(error.message).not.toContain("s3cret");
    expect(sesB.setProxyCalls).toHaveLength(0);

    // Same endpoint + same credentials is unambiguous and allowed.
    await pool.getFetch(cfg("b", "http://alice:s3cret@proxy.local:8080"));
    expect(sesB.setProxyCalls).toHaveLength(1);
  });
});
