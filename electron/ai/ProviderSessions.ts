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
 * Proxy credentials from the proxy URL are kept here in the main process
 * only: the proxy rule handed to Chromium contains no userinfo, and the
 * `login` event handler answers proxy-auth challenges from an in-memory map
 * keyed by host:port. Nothing is logged.
 */
import { app, session } from "electron";
import type { Session } from "electron";
import { parseProxyUrl } from "../../src/core/ai/types";
import type { AiProviderConfig } from "../../src/core/ai/types";
import type { ProviderFetch } from "../../src/core/ai/AiProviderClient";

interface ProxyCredentials {
  host: string;
  port: number;
  username?: string;
  password?: string;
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

/** Extracts proxy credentials (host/port/user/pass) from a full proxy URL. */
export function proxyCredentialsOf(config: AiProviderConfig): ProxyCredentials | null {
  if (!config.proxyUrl?.trim()) return null;
  try {
    const parsed = parseProxyUrl(config.proxyUrl);
    return { host: parsed.host, port: parsed.port, username: parsed.username, password: parsed.password };
  } catch {
    return null;
  }
}

function partitionFor(providerId: string): string {
  return `ai-provider-${providerId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

export class ProviderSessionPool {
  private readonly sessions = new Map<string, { ses: Session; signature: string }>();
  private readonly credentials = new Map<string, ProxyCredentials>();
  private loginHandlerAttached = false;

  /**
   * Returns the fetch implementation bound to the provider's session,
   * (re)configuring its proxy when the provider's proxy URL changed.
   */
  public getFetch(config: AiProviderConfig): ProviderFetch {
    this.attachLoginHandler();
    const creds = proxyCredentialsOf(config);
    if (creds) this.credentials.set(`${creds.host}:${creds.port}`, creds);

    const partition = partitionFor(config.id);
    const signature = config.proxyUrl?.trim() ?? "";
    let entry = this.sessions.get(config.id);
    if (!entry) {
      entry = { ses: session.fromPartition(partition, { cache: false }), signature: "" };
      this.sessions.set(config.id, entry);
    }
    if (entry.signature !== signature) {
      entry.signature = signature;
      if (signature) {
        void entry.ses.setProxy({ proxyRules: buildProxyRules(signature) }).catch(() => undefined);
      } else {
        // Direct connection: clear any previously configured proxy rules.
        void entry.ses.setProxy({ proxyRules: "direct://" }).catch(() => undefined);
      }
    }
    const ses = entry.ses;
    return (url, init) => ses.fetch(url, init);
  }

  /** Drops a provider's session (recreated lazily on next use). */
  public invalidate(providerId: string): void {
    this.sessions.delete(providerId);
  }

  public dispose(): void {
    this.sessions.clear();
    this.credentials.clear();
  }

  private attachLoginHandler(): void {
    if (this.loginHandlerAttached) return;
    this.loginHandlerAttached = true;
    app.on("login", (event, _webContents, _request, authInfo, callback) => {
      if (!authInfo.isProxy) return;
      const creds = this.credentials.get(`${authInfo.host}:${authInfo.port}`);
      if (creds && (creds.username !== undefined || creds.password !== undefined)) {
        event.preventDefault();
        callback(creds.username ?? "", creds.password ?? "");
      }
    });
  }
}
