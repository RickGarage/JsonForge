import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, KeyRound, Loader2, Plug, Plus, ShieldCheck, Trash2, XCircle } from "lucide-react";
import { ModalShell } from "./ModalShell";
import { useAgentStore } from "../../state/agentStore";
import { AiProviderInfo, assertProxySupportedByPlatform, parseProxyUrl, proxyModeOf, redactProxyUrl } from "../../core/ai/types";

interface Props {
  open: boolean;
  onClose(): void;
}

interface FormState {
  id?: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  proxyUrl: string;
  temperature: string;
  maxTokens: string;
  timeoutMs: string;
  chatPath: string;
  headers: string;
}

const PRESETS: Array<{ label: string; name: string; baseUrl: string; model: string }> = [
  { label: "OpenAI", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "OpenRouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini" },
  { label: "Ollama (local)", name: "Ollama", baseUrl: "http://localhost:11434/v1", model: "llama3.1" },
  { label: "LM Studio (local)", name: "LM Studio", baseUrl: "http://localhost:1234/v1", model: "local-model" }
];

function blankForm(): FormState {
  return {
    name: "",
    baseUrl: "",
    model: "",
    apiKey: "",
    proxyUrl: "",
    temperature: "",
    maxTokens: "",
    timeoutMs: "",
    chatPath: "",
    headers: ""
  };
}

function formFromProvider(provider: AiProviderInfo): FormState {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    model: provider.model,
    // The stored key is never sent back to the renderer: leave the field empty.
    apiKey: "",
    // Proxy password is redacted (***): saving as-is keeps the stored password.
    proxyUrl: provider.proxyUrl ?? "",
    temperature: provider.temperature !== undefined ? String(provider.temperature) : "",
    maxTokens: provider.maxTokens !== undefined ? String(provider.maxTokens) : "",
    timeoutMs: provider.timeoutMs !== undefined ? String(provider.timeoutMs) : "",
    chatPath: provider.chatPath ?? "",
    headers: provider.extraHeaders ? JSON.stringify(provider.extraHeaders) : ""
  };
}

export function AiSettingsModal({ open, onClose }: Props) {
  const providers = useAgentStore(s => s.providers);
  const activeProviderId = useAgentStore(s => s.activeProviderId);
  const credentialStorage = useAgentStore(s => s.credentialStorage);
  const secureStorageAvailable = useAgentStore(s => s.secureStorageAvailable);
  const storageBackend = useAgentStore(s => s.storageBackend);
  const storageDescription = useAgentStore(s => s.storageDescription);
  const providerMessage = useAgentStore(s => s.providerMessage);
  const providerError = useAgentStore(s => s.providerError);
  const testingConnection = useAgentStore(s => s.testingConnection);
  const connectionResult = useAgentStore(s => s.connectionResult);
  const init = useAgentStore(s => s.init);
  const saveProvider = useAgentStore(s => s.saveProvider);
  const removeProvider = useAgentStore(s => s.removeProvider);
  const clearApiKey = useAgentStore(s => s.clearApiKey);
  const selectProvider = useAgentStore(s => s.selectProvider);
  const testConnection = useAgentStore(s => s.testConnection);
  const clearConnectionResult = useAgentStore(s => s.clearConnectionResult);
  const clearProviderMessage = useAgentStore(s => s.clearProviderMessage);
  const approvalPolicy = useAgentStore(s => s.approvalPolicy);
  const setApprovalPolicy = useAgentStore(s => s.setApprovalPolicy);

  const [form, setForm] = useState<FormState>(blankForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    void init();
    clearConnectionResult();
    clearProviderMessage();
  }, [open, init, clearConnectionResult, clearProviderMessage]);

  const editingExisting = useMemo(
    () => (form.id ? providers.find(provider => provider.id === form.id) ?? null : null),
    [form.id, providers]
  );

  if (!open) return null;

  const patch = (changes: Partial<FormState>) => {
    setForm(prev => ({ ...prev, ...changes }));
    setFormError(null);
    clearConnectionResult();
  };

  const validateForm = (): string | null => {
    if (!form.name.trim()) return "Give the provider a name.";
    if (!form.baseUrl.trim()) return "API base URL is required.";
    try {
      const url = new URL(form.baseUrl.trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") return "Base URL must start with http:// or https://";
    } catch {
      return "Base URL is not a valid URL.";
    }
    if (!form.model.trim()) return "Model identifier is required.";
    if (form.proxyUrl.trim()) {
      try {
        // Strip a redacted saved password first (keep-credentials flow), then
        // validate both the URL shape and desktop-platform support - e.g.
        // authenticated SOCKS is rejected here instead of failing later.
        const candidate = form.proxyUrl.trim().replace(":***@", "@");
        parseProxyUrl(candidate);
        assertProxySupportedByPlatform(candidate);
      } catch (error) {
        return error instanceof Error ? error.message : "Proxy URL is invalid.";
      }
    }
    if (form.temperature.trim()) {
      const value = Number(form.temperature);
      if (!Number.isFinite(value) || value < 0 || value > 2) return "Temperature must be between 0 and 2.";
    }
    if (form.maxTokens.trim()) {
      const value = Number(form.maxTokens);
      if (!Number.isInteger(value) || value <= 0) return "Max tokens must be a positive whole number.";
    }
    if (form.timeoutMs.trim()) {
      const value = Number(form.timeoutMs);
      if (!Number.isFinite(value) || value <= 0) return "Timeout must be a positive number of milliseconds.";
    }
    if (form.headers.trim()) {
      try {
        const parsed = JSON.parse(form.headers) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "Extra headers must be a JSON object.";
      } catch {
        return "Extra headers must be valid JSON.";
      }
    }
    return null;
  };

  const payloadFromForm = () => ({
    id: form.id,
    name: form.name.trim(),
    baseUrl: form.baseUrl.trim(),
    model: form.model.trim(),
    // An empty key field on an existing provider means "keep the saved key".
    apiKey: form.apiKey.trim() === "" ? undefined : form.apiKey.trim(),
    proxyUrl: form.proxyUrl.trim(),
    temperature: form.temperature.trim() ? Number(form.temperature) : undefined,
    maxTokens: form.maxTokens.trim() ? Number(form.maxTokens) : undefined,
    timeoutMs: form.timeoutMs.trim() ? Number(form.timeoutMs) : undefined,
    chatPath: form.chatPath.trim() || undefined,
    extraHeaders: form.headers.trim() ? (JSON.parse(form.headers) as Record<string, string>) : undefined
  });

  const handleSave = async () => {
    const error = validateForm();
    if (error) {
      setFormError(error);
      return;
    }
    setSaving(true);
    const saved = await saveProvider(payloadFromForm());
    setSaving(false);
    if (saved) {
      setForm({ ...formFromProvider(saved), apiKey: "" });
      await selectProvider(saved.id);
    }
  };

  const handleTest = async () => {
    const error = validateForm();
    if (error) {
      setFormError(error);
      return;
    }
    const payload = payloadFromForm();
    await testConnection({
      providerId: form.id,
      config: {
        id: form.id ?? "unsaved",
        name: payload.name,
        baseUrl: payload.baseUrl,
        model: payload.model,
        apiKey: payload.apiKey,
        temperature: payload.temperature,
        maxTokens: payload.maxTokens,
        timeoutMs: payload.timeoutMs,
        chatPath: payload.chatPath,
        extraHeaders: payload.extraHeaders,
        proxyUrl: payload.proxyUrl || undefined
      }
    });
  };

  const startNew = () => {
    setForm(blankForm());
    setFormError(null);
    clearConnectionResult();
    clearProviderMessage();
  };

  const applyPreset = (preset: (typeof PRESETS)[number]) => {
    patch({ name: preset.name, baseUrl: preset.baseUrl, model: preset.model });
  };

  const keyPlaceholder = editingExisting?.hasApiKey
    ? "•••••••• (saved - leave empty to keep)"
    : "sk-… (required unless your endpoint needs none)";

  return (
    <ModalShell title="AI Provider Settings" open={open} onClose={onClose} width={760}>
      <div className="jf-aisettings">
        <div className="jf-aisettings__side">
          <div className="jf-aisettings__side-head">Providers</div>
          <div className="jf-aisettings__list">
            {providers.length === 0 && <div className="jf-aisettings__empty">No providers yet.</div>}
            {providers.map(provider => (
              <button
                key={provider.id}
                type="button"
                className={
                  "jf-aisettings__item" +
                  (provider.id === form.id ? " jf-aisettings__item--editing" : "") +
                  (provider.id === activeProviderId ? " jf-aisettings__item--active" : "")
                }
                onClick={() => {
                  setForm(formFromProvider(provider));
                  setFormError(null);
                  clearConnectionResult();
                  clearProviderMessage();
                }}
              >
                <span className="jf-aisettings__item-name">{provider.name}</span>
                <span className="jf-aisettings__item-model">{provider.model}</span>
                <span className="jf-aisettings__item-tags">
                  {provider.id === activeProviderId && <span className="jf-pill jf-pill--on">active</span>}
                  {provider.hasApiKey ? (
                    <span className="jf-pill">{provider.secure ? "key: keychain" : "key: session"}</span>
                  ) : (
                    <span className="jf-pill">no key</span>
                  )}
                  {provider.proxyUrl && <span className="jf-pill jf-pill--proxy">proxy: {provider.proxyMode}</span>}
                </span>
              </button>
            ))}
          </div>
          <button type="button" className="jf-btn jf-aisettings__add" onClick={startNew}>
            <Plus size={13} strokeWidth={2} /> New provider
          </button>
        </div>

        <div className="jf-aisettings__main">
          <div className="jf-aisettings__presets">
            <span>Quick fill:</span>
            {PRESETS.map(preset => (
              <button key={preset.label} type="button" className="jf-pill" onClick={() => applyPreset(preset)}>
                {preset.label}
              </button>
            ))}
          </div>

          <div className="jf-form jf-form--grid">
            <div className="jf-form__row">
              <label htmlFor="ai-name">Provider name</label>
              <input
                id="ai-name"
                className="jf-input"
                value={form.name}
                placeholder="My provider"
                onChange={e => patch({ name: e.target.value })}
              />
            </div>
            <div className="jf-form__row">
              <label htmlFor="ai-model">Model identifier</label>
              <input
                id="ai-model"
                className="jf-input"
                value={form.model}
                placeholder="gpt-4o-mini"
                onChange={e => patch({ model: e.target.value })}
              />
            </div>
            <div className="jf-form__row jf-form__row--wide">
              <label htmlFor="ai-url">API base URL (OpenAI-compatible)</label>
              <input
                id="ai-url"
                className="jf-input"
                value={form.baseUrl}
                placeholder="https://api.openai.com/v1"
                onChange={e => patch({ baseUrl: e.target.value })}
              />
              <span className="jf-form__hint">
                Requests go to <code>&lt;base URL&gt;/{form.chatPath.trim() || "chat/completions"}</code>. The API key is sent as a Bearer token.
              </span>
            </div>
            <div className="jf-form__row jf-form__row--wide">
              <label htmlFor="ai-key">
                <KeyRound size={12} strokeWidth={2} /> API key
              </label>
              <div className="jf-aisettings__key-row">
                <input
                  id="ai-key"
                  className="jf-input"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={form.apiKey}
                  placeholder={keyPlaceholder}
                  onChange={e => patch({ apiKey: e.target.value })}
                />
                {editingExisting?.hasApiKey && (
                  <button
                    type="button"
                    className="jf-btn jf-btn--ghost"
                    onClick={async () => {
                      await clearApiKey(editingExisting.id);
                      patch({ apiKey: "" });
                    }}
                    title="Remove the stored API key"
                  >
                    <Trash2 size={13} strokeWidth={2} /> Clear key
                  </button>
                )}
              </div>
              <span
                className={
                  "jf-form__hint jf-aisettings__storage-hint" +
                  (secureStorageAvailable ? " jf-aisettings__storage-hint--secure" : " jf-aisettings__storage-hint--session")
                }
              >
                {storageDescription ??
                  (secureStorageAvailable
                    ? "Keys are encrypted with the operating system keychain and never sent to the UI."
                    : "No OS keychain available: the key is kept in memory for this session and never written to disk.")}
                {storageBackend && (
                  <>
                    {" "}
                    <code>backend: {storageBackend}</code>
                  </>
                )}
              </span>
            </div>

            <div className="jf-form__row jf-form__row--wide">
              <label htmlFor="ai-proxy">Proxy URL (optional)</label>
              <input
                id="ai-proxy"
                className="jf-input"
                spellCheck={false}
                value={form.proxyUrl}
                placeholder="socks5://127.0.0.1:20170"
                onChange={e => patch({ proxyUrl: e.target.value })}
              />
              <span className="jf-form__hint">
                {form.proxyUrl.trim()
                  ? `Mode: ${proxyModeOf(form.proxyUrl)} · ${redactProxyUrl(form.proxyUrl) ?? ""} — only this provider's requests use it. Leave empty for a direct connection.`
                  : "Direct connection. Use a proxy URL like socks5://127.0.0.1:20170 or http://user:pass@host:8080 to route this provider through it. SOCKS proxies must be unauthenticated (no user:pass@) - the desktop networking stack cannot do SOCKS authentication; use an http:// proxy for credential-based proxies."}{" "}
                Proxies apply in the desktop app; the web build cannot route through a proxy (the browser controls networking).
              </span>
            </div>

            <div className="jf-form__row">
              <label htmlFor="ai-temp">Temperature (optional)</label>
              <input
                id="ai-temp"
                className="jf-input"
                value={form.temperature}
                placeholder="0.2"
                onChange={e => patch({ temperature: e.target.value })}
              />
            </div>
            <div className="jf-form__row">
              <label htmlFor="ai-maxtok">Max tokens (optional)</label>
              <input
                id="ai-maxtok"
                className="jf-input"
                value={form.maxTokens}
                placeholder="4096"
                onChange={e => patch({ maxTokens: e.target.value })}
              />
            </div>
            <div className="jf-form__row">
              <label htmlFor="ai-timeout">Timeout ms (optional)</label>
              <input
                id="ai-timeout"
                className="jf-input"
                value={form.timeoutMs}
                placeholder="90000"
                onChange={e => patch({ timeoutMs: e.target.value })}
              />
            </div>
            <div className="jf-form__row">
              <label htmlFor="ai-path">Chat path (optional)</label>
              <input
                id="ai-path"
                className="jf-input"
                value={form.chatPath}
                placeholder="chat/completions"
                onChange={e => patch({ chatPath: e.target.value })}
              />
            </div>
            <div className="jf-form__row jf-form__row--wide">
              <label htmlFor="ai-headers">Extra headers (optional JSON)</label>
              <textarea
                id="ai-headers"
                className="jf-input jf-aisettings__headers"
                rows={2}
                value={form.headers}
                placeholder='{"HTTP-Referer": "https://example.com"}'
                onChange={e => patch({ headers: e.target.value })}
              />
            </div>
          </div>

          {formError && (
            <div className="jf-aisettings__banner jf-aisettings__banner--error">
              <AlertTriangle size={13} strokeWidth={2} /> {formError}
            </div>
          )}
          {providerError && (
            <div className="jf-aisettings__banner jf-aisettings__banner--error">
              <XCircle size={13} strokeWidth={2} /> {providerError}
            </div>
          )}
          {providerMessage && (
            <div className="jf-aisettings__banner jf-aisettings__banner--ok">
              <Check size={13} strokeWidth={2} /> {providerMessage}
            </div>
          )}
          {connectionResult && (
            <div
              className={
                "jf-aisettings__banner " + (connectionResult.ok ? "jf-aisettings__banner--ok" : "jf-aisettings__banner--error")
              }
            >
              {connectionResult.ok ? (
                <>
                  <Check size={13} strokeWidth={2} />
                  <span>
                    Connection OK{connectionResult.latencyMs !== undefined ? ` · ${connectionResult.latencyMs} ms` : ""}
                    {connectionResult.reply ? ` · reply: “${connectionResult.reply}”` : ""}
                  </span>
                </>
              ) : (
                <>
                  <XCircle size={13} strokeWidth={2} />
                  <span>{connectionResult.message}</span>
                </>
              )}
            </div>
          )}

          <div className="jf-aisettings__safety">
            <div className="jf-aisettings__safety-head">
              <ShieldCheck size={13} strokeWidth={2} /> Agent safety
            </div>
            <div className="jf-form__row">
              <label htmlFor="ai-approval-policy">Approval policy</label>
              <select
                id="ai-approval-policy"
                className="jf-input"
                value={approvalPolicy}
                onChange={e => setApprovalPolicy(e.target.value as typeof approvalPolicy)}
              >
                <option value="destructive">Ask before destructive actions (default)</option>
                <option value="all-mutations">Ask before every change</option>
                <option value="never">Never ask (destructive actions run immediately)</option>
              </select>
              <span className="jf-form__hint">
                {approvalPolicy === "destructive"
                  ? "Normal edits run automatically. Deleting elements always asks for your approval first."
                  : approvalPolicy === "all-mutations"
                    ? "Every tool call that changes the project waits for your approval."
                    : "Not recommended: the agent can delete elements without asking. You can still Undo."}
              </span>
            </div>
          </div>

          <div className="jf-aisettings__actions">
            {form.id && (
              <button
                type="button"
                className="jf-btn jf-btn--ghost"
                onClick={async () => {
                  if (!form.id) return;
                  await removeProvider(form.id);
                  startNew();
                }}
                title="Delete this provider"
              >
                <Trash2 size={13} strokeWidth={2} /> Delete provider
              </button>
            )}
            <div className="jf-aisettings__actions-right">
              <button type="button" className="jf-btn" onClick={() => void handleTest()} disabled={testingConnection}>
                {testingConnection ? (
                  <Loader2 size={13} strokeWidth={2} className="jf-agent__spin" />
                ) : (
                  <Plug size={13} strokeWidth={2} />
                )}
                Test connection
              </button>
              <button
                type="button"
                className="jf-btn"
                onClick={async () => {
                  if (!form.id) return;
                  await selectProvider(form.id);
                }}
                disabled={!form.id || form.id === activeProviderId}
              >
                <ShieldCheck size={13} strokeWidth={2} /> Use this provider
              </button>
              <button type="button" className="jf-btn jf-btn--primary" onClick={() => void handleSave()} disabled={saving}>
                {saving ? <Loader2 size={13} strokeWidth={2} className="jf-agent__spin" /> : <Check size={13} strokeWidth={2} />}
                Save provider
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
