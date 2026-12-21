import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const userData = mkdtempSync(join(tmpdir(), "jf-ai-store-"));

/**
 * Stands in for the Electron keychain: encryptString base64-encodes, decrypt
 * reverses it, so the store logic can be checked without a real Electron app.
 */
vi.mock("electron", () => ({
  app: { getPath: () => userData },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(`enc:${text}`, "utf-8"),
    decryptString: (buffer: Buffer) => buffer.toString("utf-8").replace(/^enc:/, "")
  }
}));

import { AiProviderStore } from "../../../../electron/ai/AiProviderStore";

describe("AiProviderStore (main process, safeStorage path)", () => {
  let store: AiProviderStore;

  beforeEach(() => {
    for (const file of ["ai-providers.json", "ai-providers.json.tmp"]) {
      try {
        writeFileSync(join(userData, file), "");
      } catch {
        /* nothing to reset */
      }
    }
    try {
      mkdirSync(userData, { recursive: true });
    } catch {
      /* already exists */
    }
    store = new AiProviderStore();
  });

  it("encrypts the API key and never writes it in plain text", async () => {
    const info = await store.save({
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "sk-plain-secret"
    });
    expect(info.hasApiKey).toBe(true);
    expect(info.secure).toBe(true);
    expect(JSON.stringify(info)).not.toContain("sk-plain-secret");

    const raw = readFileSync(join(userData, "ai-providers.json"), "utf-8");
    expect(raw).toContain("OpenAI");
    expect(raw).not.toContain("sk-plain-secret");
    expect(raw).toContain("safeStorage");
  });

  it("decrypts the key for the main process only", async () => {
    const info = await store.save({
      name: "P",
      baseUrl: "https://x.test/v1",
      model: "m",
      apiKey: "secret-xyz"
    });
    expect(store.get(info.id)?.apiKey).toBe("secret-xyz");
    expect(store.state().providers[0].hasApiKey).toBe(true);
  });

  it("reloads persisted providers and keys in a fresh instance", async () => {
    const info = await store.save({
      name: "Persisted",
      baseUrl: "https://x.test/v1",
      model: "m",
      apiKey: "persist-me"
    });
    const reopened = new AiProviderStore();
    await reopened.load();
    expect(reopened.infos()).toHaveLength(1);
    expect(reopened.infos()[0].hasApiKey).toBe(true);
    expect(reopened.get(info.id)?.apiKey).toBe("persist-me");
    expect(reopened.state().activeId).toBe(info.id);
  });

  it("keeps the stored key when saving without one and clears it explicitly", async () => {
    const info = await store.save({ name: "P", baseUrl: "https://x.test/v1", model: "m", apiKey: "keep-me" });
    await store.save({ id: info.id, name: "Renamed", baseUrl: "https://x.test/v1", model: "m2" });
    expect(store.get(info.id)?.apiKey).toBe("keep-me");
    await store.clearApiKey(info.id);
    expect(store.get(info.id)?.apiKey).toBeUndefined();
    expect(store.infos()[0].hasApiKey).toBe(false);
  });

  it("removes providers and updates the active id", async () => {
    const a = await store.save({ name: "A", baseUrl: "https://x.test/v1", model: "m" });
    const b = await store.save({ name: "B", baseUrl: "https://x.test/v1", model: "m" });
    expect(store.state().activeId).toBe(a.id);
    await store.setActive(b.id);
    expect(store.state().activeId).toBe(b.id);
    await store.remove(b.id);
    expect(store.infos()).toHaveLength(1);
    expect(store.state().activeId).toBe(a.id);
  });
});
