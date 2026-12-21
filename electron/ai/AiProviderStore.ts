/**
 * Main-process storage for AI provider configuration and API keys.
 *
 * Keys are encrypted with Electron `safeStorage` (the OS keychain) whenever a
 * genuinely secure backend is available. On Linux we inspect
 * `safeStorage.getSelectedStorageBackend()`: `gnome_libsecret`, `kwallet*` are
 * real keychains, while `basic_text` is Electron's hardcoded-key obfuscation
 * and is NOT treated as a keychain. There is no silent plaintext fallback: if
 * no secure backend is usable the key is kept in memory for this session only
 * and the state says so (`credentialStorage: "session"`).
 */
import { app, safeStorage } from "electron";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  credentialFingerprint,
  isRedactedProxyUrl,
  parseProxyUrl,
  proxyModeOf,
  redactProxyUrl
} from "../../src/core/ai/types";

export type SafeStorageBackend = ReturnType<typeof safeStorage.getSelectedStorageBackend>;

export type CredentialStorageKind = "safeStorage" | "session";

export interface AiProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Per-provider proxy URL (may carry userinfo; never sent to the renderer). */
  proxyUrl?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
  chatPath?: string;
  protocol?: "openai-compatible";
  requestStreamUsage?: boolean;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  capabilities?: import("../../src/core/ai/providers/TokenRouter").ModelCapabilityProfile;
  lastCompatibilityTestAt?: number;
}

export interface AiProviderInfo extends Omit<AiProviderConfig, "apiKey"> {
  hasApiKey: boolean;
  secure: boolean;
  /** Proxy URL with the password redacted, for display in the renderer. */
  proxyUrl?: string;
  proxyMode: "direct" | "system" | "http" | "https" | "socks5" | "socks4";
  /** Non-secret grouping fingerprint for shared rate-limit budgets. */
  credentialFingerprint?: string;
}

export interface AiProviderStoreState {
  providers: AiProviderInfo[];
  activeId: string | null;
  credentialStorage: CredentialStorageKind;
  secureStorageAvailable: boolean;
  /** Which OS backend safeStorage selected (`gnome_libsecret`, `basic_text`, ...). */
  storageBackend: SafeStorageBackend | "unknown";
  /** Human-readable reason for the current storage mode, shown in settings. */
  storageDescription: string;
}

export interface AiProviderInput extends Omit<AiProviderConfig, "id"> {
  id?: string;
}

interface StoredKey {
  /** "safeStorage" = base64 of safeStorage.encryptString, "session" = not persisted. */
  storage: "safeStorage" | "session";
  value: string;
}

interface StoredProxy {
  /** Normalised proxy URL without credentials (scheme://host:port). */
  url: string;
  username?: string;
  /** Proxy password, encrypted exactly like the API key. */
  passwordKey?: StoredKey;
}

interface StoredProvider extends Omit<AiProviderConfig, "apiKey" | "proxyUrl"> {
  key?: StoredKey;
  proxy?: StoredProxy;
}

interface StoreFile {
  version: 1;
  providers: StoredProvider[];
  activeId: string | null;
}

export class AiProviderStore {
  private providers = new Map<string, StoredProvider>();
  private activeId: string | null = null;
  private loaded = false;
  /** Session-only keys when the OS keychain is unavailable. */
  private readonly sessionKeys = new Map<string, string>();
  /** Session-only proxy passwords when the OS keychain is unavailable. */
  private readonly sessionProxyPasswords = new Map<string, string>();

  private filePath(): string {
    return join(app.getPath("userData"), "ai-providers.json");
  }

  /** Raw backend reported by Electron (falls back to "unknown"). */
  public backend(): SafeStorageBackend | "unknown" {
    try {
      if (typeof safeStorage.getSelectedStorageBackend === "function") {
        return safeStorage.getSelectedStorageBackend();
      }
    } catch {
      /* not supported or called before app ready */
    }
    return "unknown";
  }

  /**
   * True only when Electron can encrypt with a real OS keychain. On Linux,
   * `basic_text` (hardcoded password, obfuscation only) is explicitly not
   * secure; `gnome_libsecret` / `kwallet*` are.
   */
  public secureAvailable(): boolean {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      if (process.platform !== "linux") return true;
      const backend = this.backend();
      if (backend === "basic_text") return false;
      if (backend === "unknown") {
        // Electron could not tell us which backend it picked. Accept only if
        // encryption is available - this is the pre-backend-API fallback.
        return true;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Explains the current credential storage mode for the settings UI. */
  public storageDescription(): string {
    const backend = this.backend();
    if (this.secureAvailable()) {
      switch (backend) {
        case "gnome_libsecret":
          return "API keys are encrypted by the OS keychain (libsecret / GNOME Keyring).";
        case "kwallet":
        case "kwallet5":
        case "kwallet6":
          return "API keys are encrypted by the OS keychain (KWallet).";
        default:
          return process.platform === "linux"
            ? "API keys are encrypted by the OS keychain."
            : "API keys are encrypted by the OS keychain.";
      }
    }
    if (process.platform === "linux" && backend === "basic_text") {
      return (
        "No OS keychain is available (Electron fell back to basic_text, which is not a real keychain). " +
        "API keys are kept in memory for this session only and are never written to disk. " +
        "To persist keys, install gnome-keyring or KWallet and unlock it."
      );
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return "Secure storage is unavailable on this system. API keys are kept in memory for this session only and are never written to disk.";
    }
    return "API keys are kept in memory for this session only and are never written to disk.";
  }

  public async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const text = await readFile(this.filePath(), "utf-8");
      const parsed = JSON.parse(text) as Partial<StoreFile>;
      if (parsed.version !== 1) return;
      this.activeId = parsed.activeId ?? null;
      for (const provider of parsed.providers ?? []) {
        if (!provider || typeof provider.id !== "string") continue;
        // A key written as "session" should not have been persisted; drop it.
        const safe = provider.key?.storage === "safeStorage" ? provider.key : undefined;
        const proxy =
          provider.proxy && provider.proxy.passwordKey?.storage === "safeStorage"
            ? provider.proxy
            : provider.proxy
              ? { ...provider.proxy, passwordKey: undefined }
              : undefined;
        this.providers.set(provider.id, { ...provider, key: safe, proxy });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") console.warn("[ai] could not read provider store:", (error as Error).message);
    }
  }

  private async persist(): Promise<void> {
    const payload: StoreFile = {
      version: 1,
      activeId: this.activeId,
      providers: [...this.providers.values()]
    };
    try {
      const path = this.filePath();
      await mkdir(join(path, ".."), { recursive: true });
      const tmp = `${path}.tmp`;
      await writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: "utf-8", mode: 0o600 });
      await rename(tmp, path);
    } catch (error) {
      console.warn("[ai] could not persist provider store:", (error as Error).message);
    }
  }

  private decryptKey(provider: StoredProvider): string | undefined {
    const session = this.sessionKeys.get(provider.id);
    if (session !== undefined) return session;
    if (!provider.key) return undefined;
    if (provider.key.storage === "safeStorage") {
      try {
        // Only decrypt when a secure backend is available; when the keychain
        // has gone away the stored blob is unreadable by design.
        if (!this.secureAvailable()) return undefined;
        return safeStorage.decryptString(Buffer.from(provider.key.value, "base64"));
      } catch (error) {
        console.warn("[ai] could not decrypt API key:", (error as Error).message);
        return undefined;
      }
    }
    return undefined;
  }

  /** Reassembles the full proxy URL (with decrypted password) for main-process use. */
  private fullProxyUrl(provider: StoredProvider): string | undefined {
    if (!provider.proxy) return undefined;
    let password: string | undefined;
    const sessionPassword = this.sessionProxyPasswords.get(provider.id);
    if (sessionPassword !== undefined) {
      password = sessionPassword;
    } else if (provider.proxy.passwordKey?.storage === "safeStorage" && this.secureAvailable()) {
      try {
        password = safeStorage.decryptString(Buffer.from(provider.proxy.passwordKey.value, "base64"));
      } catch {
        password = undefined;
      }
    }
    const url = new URL(provider.proxy.url);
    if (provider.proxy.username) url.username = provider.proxy.username;
    if (password) url.password = password;
    return url.toString().replace(/\/+$/, "");
  }

  public info(provider: StoredProvider): AiProviderInfo {
    const { key: _key, proxy: _proxy, ...rest } = provider;
    const apiKey = this.decryptKey(provider);
    const proxyUrl = redactProxyUrl(this.fullProxyUrl(provider));
    return {
      ...rest,
      proxyUrl,
      proxyMode: proxyModeOf(proxyUrl),
      credentialFingerprint: credentialFingerprint(provider.baseUrl, apiKey),
      hasApiKey: Boolean(apiKey && apiKey.length > 0),
      secure: this.secureAvailable() && !this.sessionKeys.has(provider.id)
    };
  }

  public state(): AiProviderStoreState {
    const available = this.secureAvailable();
    return {
      providers: [...this.providers.values()].map(provider => this.info(provider)),
      activeId: this.activeId,
      credentialStorage: available ? "safeStorage" : "session",
      secureStorageAvailable: available,
      storageBackend: this.backend(),
      storageDescription: this.storageDescription()
    };
  }

  public infos(): AiProviderInfo[] {
    return [...this.providers.values()].map(provider => this.info(provider));
  }

  public get(id: string): AiProviderConfig | undefined {
    const stored = this.providers.get(id);
    if (!stored) return undefined;
    const apiKey = this.decryptKey(stored);
    const { key: _key, proxy: _proxy, ...rest } = stored;
    return { ...rest, apiKey, proxyUrl: this.fullProxyUrl(stored) };
  }

  public async save(input: AiProviderInput): Promise<AiProviderInfo> {
    const id = input.id && this.providers.has(input.id) ? input.id : input.id ?? `provider-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const existing = this.providers.get(id);
    const { apiKey: incomingKey, proxyUrl: incomingProxy, ...rest } = input;

    const provider: StoredProvider = {
      ...existing,
      ...rest,
      id,
      name: (input.name ?? "").trim() || "AI Provider",
      baseUrl: (input.baseUrl ?? "").trim(),
      model: (input.model ?? "").trim(),
      protocol: "openai-compatible"
    };

    // Proxy: undefined = keep stored proxy; "" = direct (clear); a redacted
    // URL (password shown as ***) keeps the stored password; anything else is
    // parsed fresh and its password encrypted exactly like the API key.
    if (incomingProxy !== undefined) {
      const raw = (incomingProxy ?? "").trim();
      if (!raw) {
        provider.proxy = undefined;
        this.sessionProxyPasswords.delete(id);
      } else if (isRedactedProxyUrl(raw)) {
        const parsed = parseProxyUrl(raw.replace(":***@", "@"));
        provider.proxy = {
          url: parsed.url,
          username: parsed.username,
          passwordKey: existing?.proxy?.passwordKey
        };
        const kept = this.sessionProxyPasswords.get(id);
        if (kept !== undefined) this.sessionProxyPasswords.set(id, kept);
      } else {
        const parsed = parseProxyUrl(raw);
        let passwordKey: StoredKey | undefined;
        if (parsed.password) {
          if (this.secureAvailable()) {
            passwordKey = {
              storage: "safeStorage",
              value: safeStorage.encryptString(parsed.password).toString("base64")
            };
            this.sessionProxyPasswords.delete(id);
          } else {
            this.sessionProxyPasswords.set(id, parsed.password);
          }
        } else {
          this.sessionProxyPasswords.delete(id);
        }
        provider.proxy = { url: parsed.url, username: parsed.username, passwordKey };
      }
    }

    // undefined apiKey means "leave the stored key alone"; "" clears it.
    if (incomingKey !== undefined && incomingKey !== null) {
      const key = String(incomingKey).trim();
      if (key.length === 0) {
        provider.key = undefined;
        this.sessionKeys.delete(id);
      } else if (this.secureAvailable()) {
        const encrypted = safeStorage.encryptString(key).toString("base64");
        provider.key = { storage: "safeStorage", value: encrypted };
        this.sessionKeys.delete(id);
      } else {
        // No keychain: keep the key out of the file and in memory for this session.
        provider.key = undefined;
        this.sessionKeys.set(id, key);
      }
    }

    this.providers.set(id, provider);
    if (!this.activeId) this.activeId = id;
    await this.persist();
    return this.info(provider);
  }

  public async remove(id: string): Promise<void> {
    this.providers.delete(id);
    this.sessionKeys.delete(id);
    this.sessionProxyPasswords.delete(id);
    if (this.activeId === id) this.activeId = this.providers.keys().next().value ?? null;
    await this.persist();
  }

  public async setActive(id: string | null): Promise<void> {
    this.activeId = id && this.providers.has(id) ? id : null;
    await this.persist();
  }

  public async clearApiKey(id: string): Promise<void> {
    const provider = this.providers.get(id);
    if (!provider) return;
    provider.key = undefined;
    this.sessionKeys.delete(id);
    await this.persist();
  }

  /** Resets the in-memory state; used by tests. */
  public reset(): void {
    this.providers.clear();
    this.sessionKeys.clear();
    this.sessionProxyPasswords.clear();
    this.activeId = null;
    this.loaded = false;
  }
}
