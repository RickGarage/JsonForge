/**
 * Per-provider network transports for the Electron main process.
 *
 * Each AI provider gets its own isolated `session` (partition), configured
 * with that provider's proxy via `session.setProxy()`, and requests go out
 * through that session's `fetch()` - so streaming, connection tests and
 * tool-calling traffic all honour the proxy, and one provider's proxy never
 * affects another provider or the rest of the app. The default (window)
 * session is never touched.
 *
 * Reliability rules (a proxy must never be half-configured or silently
 * bypassed):
 * - `getFetch()` is ASYNC. `session.setProxy()` is awaited before any fetch
 *   function is handed out; a configuration failure rejects the promise and
 *   NO request is issued (explicit direct mode is the only way to go direct).
 * - Configuration changes are serialised per provider: concurrent callers
 *   queue behind the in-flight `setProxy()`, so a request can never race
 *   ahead on a stale/unconfigured session. After applying new rules the
 *   session's pooled connections are closed (`closeAllConnections()`), so
 *   no keep-alive socket bound to the old proxy can be reused.
 * - A fetch handed out for signature N refuses to run once the provider's
 *   applied signature has moved on - it fails loudly instead of quietly
 *   using whatever the session happens to be configured with now.
 *
 * Loopback: Chromium IMPLICITLY bypasses the proxy for loopback targets
 * (127.0.0.0/8, ::1, localhost). For an explicitly configured provider
 * proxy that is wrong - the user asked for ALL of that provider's traffic
 * to go through the proxy (local AI endpoints included) - so the rules
 * carry `<-loopback>` to remove the implicit bypass.
 *
 * Credentials: Chromium cannot authenticate `session.fetch()` requests
 * to an HTTP(S) proxy - credentials in proxy rules are rejected and
 * Electron's app-level `login` event does not service main-process fetch
 * challenges (both verified empirically; see HttpProxyBridge). So for
 * HTTP/HTTPS proxies WITH credentials the pool runs a tiny loopback
 * auth-terminating bridge (see HttpProxyBridge.ts) and points Chromium
 * at it; the bridge injects Proxy-Authorization towards the real
 * upstream. The app-level `login` handler is still attached as a
 * fallback for browser-originated requests, matched by host:port.
 * Isolation: if two providers point at the same proxy endpoint with
 * DIFFERENT credentials, the later configuration is rejected with a
 * clear error instead of letting bridges/challenges mix the secrets up -
 * no credential ever crosses between providers. Chromium's SOCKS4/SOCKS5
 * stack is unauthenticated - authenticated SOCKS URLs are rejected up
 * front (see `assertProxySupportedByPlatform`) rather than silently
 * downgraded. Nothing credential-bearing is logged.
 */
import { app, session } from "electron";
import type { Session } from "electron";
import { parseProxyUrl, redactProxyUrl, assertProxySupportedByPlatform, rebuildProxyUrl, AiProviderError } from "../../src/core/ai/types";
import type { AiProviderConfig, ParsedProxyUrl } from "../../src/core/ai/types";
import type { ProviderFetch } from "../../src/core/ai/AiProviderClient";
import { startHttpAuthBridge } from "./HttpProxyBridge";
import type { HttpAuthBridge } from "./HttpProxyBridge";

interface ProxyCredentials {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

interface ProxyTarget {
  /** Full normalised URL incl. credentials ("" = explicit direct). */
  signature: string;
  /** Chromium proxy rules for the upstream endpoint (no userinfo). */
  rules: string;
  /** Redacted URL for error messages. */
  redacted?: string;
  /** Credentials for the login handler (HTTP/HTTPS auth only). */
  credentials: ProxyCredentials | null;
}

interface SessionEntry {
  ses: Session;
  /** Serialises setProxy() applications for this provider. */
  chain: Promise<void>;
  /** Signature currently applied to the Chromium session (undefined = none). */
  appliedSignature?: string;
  /** Fetch bound to appliedSignature; dropped on any config change. */
  fetchFn?: ProviderFetch;
  /** Credentials for THIS session's proxy only. */
  credentials: ProxyCredentials | null;
  /** Loopback HTTP-auth bridge for this entry (HTTP(S) credentialed proxies). */
  bridge?: HttpAuthBridge;
  /** Identifies the upstream the current bridge was started for. */
  bridgeKey?: string;
}

/**
 * Builds the Chromium proxy rule for a proxy URL (`socks5://127.0.0.1:20170`
 * stays exactly that). Credentials are stripped - they are supplied through
 * the login handler instead. Pure function, unit tested.
 */
export function buildProxyRules(proxyUrl: string): string {
  const parsed = parseProxyUrl(proxyUrl);
  return `${parsed.mode}://${parsed.host}:${parsed.port}`;
}

/**
 * Extracts usable proxy credentials for the Electron login handler.
 * Only HTTP/HTTPS proxies can authenticate in Chromium; for SOCKS modes
 * credentials are unusable (and rejected by `describeProxyConfig`), so this
 * returns null there. Pure function, unit tested.
 */
export function proxyCredentialsOf(config: AiProviderConfig): ProxyCredentials | null {
  if (!config.proxyUrl?.trim()) return null;
  try {
    const parsed = parseProxyUrl(config.proxyUrl);
    if (parsed.mode !== "http" && parsed.mode !== "https") return null;
    if (parsed.username === undefined && parsed.password === undefined) return null;
    return { host: parsed.host, port: parsed.port, username: parsed.username, password: parsed.password };
  } catch {
    return null;
  }
}

/**
 * Validates a provider's proxy config and describes the target Chromium
 * state. Throws `AiProviderError` (config) for invalid URLs and for
 * configurations the Electron stack cannot honour (authenticated SOCKS,
 * redacted passwords) - callers must surface this, never fall back.
 */
export function describeProxyConfig(config: AiProviderConfig): ProxyTarget {
  const raw = config.proxyUrl?.trim() ?? "";
  if (!raw) {
    // Explicit direct mode - the ONLY way a provider connects without a proxy.
    return { signature: "", rules: "direct://", credentials: null };
  }
  assertProxySupportedByPlatform(raw);
  const parsed: ParsedProxyUrl = parseProxyUrl(raw);
  const credentials = proxyCredentialsOf(config);
  const bare = `${parsed.mode}://${parsed.host}:${parsed.port}`;
  return {
    signature: rebuildProxyUrl(parsed),
    rules: bare,
    redacted: redactProxyUrl(raw),
    credentials
  };
}

/**
 * Chromium removes its implicit loopback proxy bypass when this token is
 * present in the bypass rules. Without it, requests to 127.0.0.1/localhost
 * AI endpoints would silently skip an explicitly configured proxy.
 */
export const PROXY_BYPASS_RULES = "<-loopback>";

function partitionFor(providerId: string): string {
  return `ai-provider-${providerId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

/** Scrubs a credential out of a message that is about to be shown/logged. */
function scrub(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("***") : text;
}

export class ProviderSessionPool {
  private readonly sessions = new Map<string, SessionEntry>();
  private loginHandlerAttached = false;

  /**
   * Returns a fetch bound to the provider's session, (re)configuring its
   * proxy first. The returned promise resolves only after `setProxy()` has
   * succeeded for the provider's CURRENT configuration; it rejects (with no
   * request issued) when the proxy cannot be configured.
   */
  public async getFetch(config: AiProviderConfig): Promise<ProviderFetch> {
    const target = describeProxyConfig(config);
    this.ensureLoginHandler();
    const entry = this.entryFor(config.id);
    // Record intent synchronously so conflict detection below sees
    // concurrent configurations from other providers, then reject
    // ambiguous credential sharing before anything is applied.
    entry.credentials = target.credentials;
    this.assertNoCredentialConflict(config, target);
    // Serialise configuration per provider: a second caller with a changed
    // proxy waits for the in-flight setProxy() instead of racing it.
    const task = entry.chain.then(() => this.applyTarget(entry, config, target));
    entry.chain = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  }

  /** Drops a provider's session state (recreated lazily on next use). */
  public invalidate(providerId: string): void {
    const entry = this.sessions.get(providerId);
    if (!entry) return;
    this.sessions.delete(providerId);
    entry.credentials = null;
    entry.fetchFn = undefined;
    entry.appliedSignature = undefined;
    const bridge = entry.bridge;
    entry.bridge = undefined;
    entry.bridgeKey = undefined;
    if (bridge) void bridge.close().catch(() => undefined);
    try {
      entry.ses.closeAllConnections();
    } catch {
      /* best effort - the session is being discarded anyway */
    }
  }

  public dispose(): void {
    for (const entry of this.sessions.values()) {
      entry.credentials = null;
      entry.fetchFn = undefined;
      const bridge = entry.bridge;
      entry.bridge = undefined;
      entry.bridgeKey = undefined;
      if (bridge) void bridge.close().catch(() => undefined);
      try {
        entry.ses.closeAllConnections();
      } catch {
        /* best effort during shutdown */
      }
    }
    this.sessions.clear();
  }

  private entryFor(providerId: string): SessionEntry {
    const existing = this.sessions.get(providerId);
    if (existing) return existing;
    const ses = session.fromPartition(partitionFor(providerId), { cache: false });
    const entry: SessionEntry = { ses, chain: Promise.resolve(), credentials: null };
    this.sessions.set(providerId, entry);
    return entry;
  }

  /**
   * Attaches Electron's app-level proxy-auth handler exactly once. It
   * answers challenges from the pool entries' credentials matched by
   * host:port; `assertNoCredentialConflict` guarantees at most one distinct
   * credential pair exists per endpoint, so the answer is never ambiguous
   * and credentials never cross between providers.
   */
  private ensureLoginHandler(): void {
    if (this.loginHandlerAttached) return;
    this.loginHandlerAttached = true;
    app.on("login", (event, _webContents, _details, authInfo, callback) => {
      if (!authInfo.isProxy) return;
      for (const entry of this.sessions.values()) {
        const creds = entry.credentials;
        if (creds && creds.host === authInfo.host && creds.port === authInfo.port) {
          event.preventDefault();
          callback(creds.username ?? "", creds.password ?? "");
          return;
        }
      }
    });
  }

  /**
   * Rejects a provider whose proxy endpoint is already claimed by another
   * provider with different credentials. Electron's `login` event carries
   * only the proxy host:port - with two different credential pairs for one
   * endpoint there would be no correct answer, so we fail loudly instead.
   */
  private assertNoCredentialConflict(config: AiProviderConfig, target: ProxyTarget): void {
    const mine = target.credentials;
    if (!mine) return;
    for (const [otherId, other] of this.sessions) {
      if (otherId === config.id) continue;
      const theirs = other.credentials;
      if (!theirs) continue;
      if (
        theirs.host === mine.host &&
        theirs.port === mine.port &&
        (theirs.username !== mine.username || theirs.password !== mine.password)
      ) {
        throw new AiProviderError(
          "config",
          `Proxy ${target.redacted ?? ""} is already used by another provider with different credentials. ` +
            "The desktop networking stack cannot tell their authentication challenges apart, so this configuration was rejected instead of risking mixed-up credentials. " +
            "Use the same proxy credentials for both providers, or a different proxy endpoint for one of them."
        );
      }
    }
  }

  private async applyTarget(entry: SessionEntry, config: AiProviderConfig, target: ProxyTarget): Promise<ProviderFetch> {
    if (entry.appliedSignature === target.signature && entry.fetchFn) {
      return entry.fetchFn;
    }
    // Config changed (or first use): nothing bound to the old signature may
    // be handed out any more, and pooled connections to the old proxy must
    // not be reused.
    entry.fetchFn = undefined;
    entry.credentials = target.credentials;

    // Credentialed HTTP(S) proxy: Chromium gets loopback bridge rules and
    // the bridge injects Proxy-Authorization upstream (see header).
    let rules = target.rules;
    if (target.credentials) {
      const creds = target.credentials;
      const bridgeKey = `${creds.host}:${creds.port}|${creds.username ?? ""}|${creds.password ?? ""}`;
      if (entry.bridge && entry.bridgeKey === bridgeKey) {
        rules = entry.bridge.proxyUrl;
      } else {
        if (entry.bridge) {
          await entry.bridge.close().catch(() => undefined);
          entry.bridge = undefined;
          entry.bridgeKey = undefined;
        }
        let bridge: HttpAuthBridge;
        try {
          bridge = await startHttpAuthBridge({
            host: creds.host,
            port: creds.port,
            username: creds.username,
            password: creds.password
          });
        } catch (error) {
          entry.appliedSignature = undefined;
          const detail = scrub(error instanceof Error ? error.message : String(error), creds.password);
          throw new AiProviderError(
            "config",
            `Could not start the local proxy bridge for ${target.redacted ?? ""} (provider "${config.name}"): ${detail}. No request was sent.`
          );
        }
        entry.bridge = bridge;
        entry.bridgeKey = bridgeKey;
        rules = bridge.proxyUrl;
      }
    } else if (entry.bridge) {
      await entry.bridge.close().catch(() => undefined);
      entry.bridge = undefined;
      entry.bridgeKey = undefined;
    }

    try {
      await entry.ses.setProxy(
        rules === "direct://" ? { proxyRules: rules } : { proxyRules: rules, proxyBypassRules: PROXY_BYPASS_RULES }
      );
    } catch (error) {
      entry.appliedSignature = undefined;
      const detail = scrub(error instanceof Error ? error.message : String(error), target.credentials?.password);
      const where = target.redacted ? ` (${target.redacted})` : "";
      throw new AiProviderError(
        "config",
        `Could not configure the proxy${where} for provider "${config.name}": ${detail}. No request was sent - check the proxy settings for this provider.`
      );
    }
    entry.ses.closeAllConnections();
    entry.appliedSignature = target.signature;

    const ses = entry.ses;
    const signature = target.signature;
    const fetchFn: ProviderFetch = (url, init) => {
      if (entry.appliedSignature !== signature) {
        return Promise.reject(
          new AiProviderError(
            "config",
            `Proxy settings for provider "${config.name}" changed while a request was starting; please retry the request.`
          )
        );
      }
      return ses.fetch(url, init);
    };
    entry.fetchFn = fetchFn;
    return fetchFn;
  }
}
