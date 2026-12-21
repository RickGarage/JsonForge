import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Linux credential storage tests: the backend reported by
 * `safeStorage.getSelectedStorageBackend()` decides whether a key may be
 * persisted. `basic_text` is Electron's hardcoded-password mode and must be
 * treated like "no keychain" (session memory only, never written to disk).
 */
const state = {
  userData: mkdtempSync(join(tmpdir(), "jf-ai-linux-")),
  platform: "linux" as NodeJS.Platform,
  encryptionAvailable: true,
  backend: "gnome_libsecret" as ReturnType<typeof import("electron").safeStorage.getSelectedStorageBackend>,
  hasBackendApi: true
};

vi.mock("electron", () => ({
  app: { getPath: () => state.userData },
  safeStorage: {
    isEncryptionAvailable: () => state.encryptionAvailable,
    getSelectedStorageBackend: () => {
      if (!state.hasBackendApi) throw new Error("not supported");
      return state.backend;
    },
    encryptString: (text: string) => Buffer.from(`enc:${text}`, "utf-8"),
    decryptString: (buffer: Buffer) => buffer.toString("utf-8").replace(/^enc:/, "")
  }
}));

import { AiProviderStore } from "../../../../electron/ai/AiProviderStore";

function resetUserData(): void {
  state.userData = mkdtempSync(join(tmpdir(), "jf-ai-linux-"));
}

function storeFile(userData: string): string {
  return join(userData, "ai-providers.json");
}

describe("AiProviderStore Linux keychain detection", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    resetUserData();
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    state.encryptionAvailable = true;
    state.backend = "gnome_libsecret";
    state.hasBackendApi = true;
  });

  it("stores keys with safeStorage when libsecret is the backend (GNOME Keyring / XFCE with gnome-keyring)", async () => {
    const store = new AiProviderStore();
    const info = await store.save({
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-libsecret"
    });
    expect(info.hasApiKey).toBe(true);
    expect(info.secure).toBe(true);

    const snap = store.state();
    expect(snap.credentialStorage).toBe("safeStorage");
    expect(snap.secureStorageAvailable).toBe(true);
    expect(snap.storageBackend).toBe("gnome_libsecret");
    expect(snap.storageDescription).toContain("libsecret");

    const raw = readFileSync(storeFile(state.userData), "utf-8");
    expect(raw).toContain("safeStorage");
    expect(raw).not.toContain("sk-libsecret");
  });

  it("supports KWallet backends as secure", async () => {
    state.backend = "kwallet6";
    const store = new AiProviderStore();
    const info = await store.save({ name: "K", baseUrl: "https://x.test/v1", model: "m", apiKey: "k-secret" });
    expect(info.secure).toBe(true);
    expect(store.state().credentialStorage).toBe("safeStorage");
    expect(store.state().storageBackend).toBe("kwallet6");
  });

  it("treats basic_text as insecure: key stays in memory and never reaches disk", async () => {
    state.backend = "basic_text";
    const store = new AiProviderStore();
    const info = await store.save({
      name: "Ollama",
      baseUrl: "http://localhost:11434/v1",
      model: "llama3.1",
      apiKey: "sk-basic-text-secret"
    });

    // Session-only: available now, but not advertised as secure.
    expect(info.hasApiKey).toBe(true);
    expect(info.secure).toBe(false);
    const snap = store.state();
    expect(snap.credentialStorage).toBe("session");
    expect(snap.secureStorageAvailable).toBe(false);
    expect(snap.storageBackend).toBe("basic_text");
    expect(snap.storageDescription).toMatch(/basic_text/);
    expect(snap.storageDescription).toMatch(/memory/i);

    // The key still works for the current session.
    expect(store.get(info.id)?.apiKey).toBe("sk-basic-text-secret");

    // It is never written to disk - not plaintext, not even obfuscated.
    const raw = readFileSync(storeFile(state.userData), "utf-8");
    expect(raw).not.toContain("sk-basic-text-secret");
    expect(raw).not.toContain("safeStorage");
    expect(raw).not.toContain("\"key\"");

    // A restart loses the session key.
    const reopened = new AiProviderStore();
    await reopened.load();
    expect(reopened.get(info.id)?.apiKey).toBeUndefined();
    expect(reopened.infos()[0].hasApiKey).toBe(false);
  });

  it("keeps the key in memory when encryption is unavailable", async () => {
    state.encryptionAvailable = false;
    state.backend = "unknown";
    const store = new AiProviderStore();
    const info = await store.save({ name: "P", baseUrl: "https://x.test/v1", model: "m", apiKey: "k-session" });
    expect(info.hasApiKey).toBe(true);
    expect(info.secure).toBe(false);
    expect(store.state().credentialStorage).toBe("session");
    expect(store.state().storageDescription).toMatch(/unavailable|memory|session/i);
    const raw = readFileSync(storeFile(state.userData), "utf-8");
    expect(raw).not.toContain("k-session");
  });

  it("does not fail when getSelectedStorageBackend is missing or throws", async () => {
    state.hasBackendApi = false;
    const store = new AiProviderStore();
    expect(store.backend()).toBe("unknown");
    // Encryption is available and no backend info -> still allowed (Electron < 19 fallback).
    const info = await store.save({ name: "Legacy", baseUrl: "https://x.test/v1", model: "m", apiKey: "legacy-key" });
    expect(info.secure).toBe(true);
    expect(store.state().storageBackend).toBe("unknown");
  });

  it("does not treat a failed keychain later as permission to write plaintext", async () => {
    // Save secure first.
    const store = new AiProviderStore();
    const info = await store.save({ name: "P", baseUrl: "https://x.test/v1", model: "m", apiKey: "first-key" });
    expect(info.hasApiKey).toBe(true);

    // Now the keychain disappears (basic_text) and the user saves a new key.
    state.backend = "basic_text";
    const second = await store.save({ id: info.id, name: "P", baseUrl: "https://x.test/v1", model: "m", apiKey: "second-key" });
    expect(second.secure).toBe(false);
    expect(store.get(info.id)?.apiKey).toBe("second-key");

    const raw = readFileSync(storeFile(state.userData), "utf-8");
    expect(raw).not.toContain("second-key");
    expect(raw).not.toContain("first-key");
  });

  it("reports unknown backend descriptions without claiming a keychain on non-Linux", async () => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    state.backend = "unknown";
    const store = new AiProviderStore();
    // On non-Linux platforms isEncryptionAvailable is the source of truth.
    expect(store.secureAvailable()).toBe(true);
    expect(store.state().credentialStorage).toBe("safeStorage");
  });

  it("migrates a corrupt or missing store file without crashing", async () => {
    state.userData = mkdtempSync(join(tmpdir(), "jf-ai-linux-"));
    mkdirSync(state.userData, { recursive: true });
    writeFileSync(storeFile(state.userData), "{not json");
    const store = new AiProviderStore();
    await store.load();
    expect(store.infos()).toHaveLength(0);
    expect(store.state().credentialStorage).toBe("safeStorage");
  });
});
