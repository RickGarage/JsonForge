import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Check, FlaskConical, Gauge, KeyRound, Loader2, Plug, Plus, ShieldCheck, Trash2, XCircle } from "lucide-react";
import { ModalShell } from "./ModalShell";
import { useAgentStore } from "../../state/agentStore";
import { AiProviderInfo, assertProxySupportedByPlatform, parseProxyUrl, proxyModeOf, redactProxyUrl } from "../../core/ai/types";
import {
  TOKENROUTER_BASE_URL,
  TOKENROUTER_MODEL_CATALOG,
  TOKENROUTER_MODELS_URL,
  isTokenRouterConfig,
  tokenRouterModelInfo
} from "../../core/ai/providers/TokenRouter";
import { useReliabilityStore } from "../../state/reliabilityStore";
import type { ReliabilitySettings } from "../../core/ai/types";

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
  inputPricePer1M: string;
  outputPricePer1M: string;
  requestStreamUsage: boolean;
}

const PRESETS: Array<{ label: string; name: string; baseUrl: string; model: string; streamUsage?: boolean }> = [
  { label: "OpenAI", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  {
    label: "TokenRouter",
    name: "TokenRouter",
    baseUrl: TOKENROUTER_BASE_URL,
    // Example ID from the official catalog - replace with any current model
    // ID from tokenrouter.com/models (free text in the model field).
    model: TOKENROUTER_MODEL_CATALOG[0]?.id ?? "",
    streamUsage: true
  },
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
    headers: "",
    inputPricePer1M: "",
    outputPricePer1M: "",
    requestStreamUsage: true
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
    headers: provider.extraHeaders ? JSON.stringify(provider.extraHeaders) : "",
    inputPricePer1M: provider.inputPricePer1M !== undefined ? String(provider.inputPricePer1M) : "",
    outputPricePer1M: provider.outputPricePer1M !== undefined ? String(provider.outputPricePer1M) : "",
    requestStreamUsage: provider.requestStreamUsage ?? true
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
  const reliabilityInit = useReliabilityStore(s => s.init);
  const compatTestingProviderId = useReliabilityStore(s => s.compatTestingProviderId);
  const compatReport = useReliabilityStore(s => s.compatReport);
  const runCompatibilityTest = useReliabilityStore(s => s.runCompatibilityTest);

  const [form, setForm] = useState<FormState>(blankForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    void init();
    void reliabilityInit();
    clearConnectionResult();
    clearProviderMessage();
  }, [open, init, reliabilityInit, clearConnectionResult, clearProviderMessage]);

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
    extraHeaders: form.headers.trim() ? (JSON.parse(form.headers) as Record<string, string>) : undefined,
    inputPricePer1M: form.inputPricePer1M.trim() ? Number(form.inputPricePer1M) : undefined,
    outputPricePer1M: form.outputPricePer1M.trim() ? Number(form.outputPricePer1M) : undefined,
    requestStreamUsage: form.requestStreamUsage,
    // Compatibility results belong to the saved configuration; a plain
    // settings save must not erase them.
    capabilities: editingExisting?.capabilities,
    lastCompatibilityTestAt: editingExisting?.lastCompatibilityTestAt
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
    patch({
      name: preset.name,
      baseUrl: preset.baseUrl,
      model: preset.model,
      ...(preset.streamUsage !== undefined ? { requestStreamUsage: preset.streamUsage } : {})
    });
  };

  const formIsTokenRouter = isTokenRouterConfig({ baseUrl: form.baseUrl });
  const tokenRouterInfo = formIsTokenRouter && form.model.trim() ? tokenRouterModelInfo(form.model) : null;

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
                  {provider.capabilities?.agentCompatible && <span className="jf-pill jf-pill--on">agent ✓</span>}
                  {provider.capabilities && provider.capabilities.agentCompatible === false && provider.capabilities.testedAt && (
                    <span className="jf-pill jf-pill--warn">agent not verified</span>
                  )}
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
                placeholder={formIsTokenRouter ? "upstream/model-id (free text)" : "gpt-4o-mini"}
                list={formIsTokenRouter ? "jf-tokenrouter-models" : undefined}
                onChange={e => patch({ model: e.target.value })}
              />
              {formIsTokenRouter && (
                <>
                  <datalist id="jf-tokenrouter-models">
                    {TOKENROUTER_MODEL_CATALOG.map(model => (
                      <option key={model.id} value={model.id}>
                        {model.name}
                      </option>
                    ))}
                  </datalist>
                  <span className="jf-form__hint">
                    TokenRouter model IDs look like <code>upstream/model</code>
                    {tokenRouterInfo ? (
                      <>
                        {" "}· this one routes via <code>{tokenRouterInfo.upstream || "?"}</code>
                      </>
                    ) : null}
                    . Browse the live catalog at{" "}
                    <a href={TOKENROUTER_MODELS_URL} target="_blank" rel="noreferrer">
                      tokenrouter.com/models
                    </a>{" "}
                    and paste any current ID - availability and pricing change there, not here.
                  </span>
                </>
              )}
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
            <div className="jf-form__row">
              <label htmlFor="ai-input-price">Input price $/1M tokens (optional)</label>
              <input
                id="ai-input-price"
                className="jf-input"
                value={form.inputPricePer1M}
                placeholder="e.g. 0.15"
                onChange={e => patch({ inputPricePer1M: e.target.value })}
              />
              <span className="jf-form__hint">Only used for cost estimates from provider-confirmed usage. Leave empty when unknown - JsonForge never invents pricing.</span>
            </div>
            <div className="jf-form__row">
              <label htmlFor="ai-output-price">Output price $/1M tokens (optional)</label>
              <input
                id="ai-output-price"
                className="jf-input"
                value={form.outputPricePer1M}
                placeholder="e.g. 0.60"
                onChange={e => patch({ outputPricePer1M: e.target.value })}
              />
            </div>
            <div className="jf-form__row jf-form__row--wide">
              <label className="jf-aisettings__check">
                <input
                  type="checkbox"
                  checked={form.requestStreamUsage}
                  onChange={e => patch({ requestStreamUsage: e.target.checked })}
                />{" "}
                Request provider-reported usage on streamed replies (stream_options.include_usage)
              </label>
              <span className="jf-form__hint">When the provider supports it, token counts are confirmed by the provider; otherwise JsonForge estimates locally and labels them as estimates.</span>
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
              <FlaskConical size={13} strokeWidth={2} /> Agent compatibility (per model)
            </div>
            {form.id ? (
              <>
                <div className="jf-form__hint">
                  “Test connection” only proves the endpoint answers once. This test verifies what the agent actually
                  needs from the <strong>saved</strong> configuration - streaming, tool calling and multi-round tool
                  continuation - and records the result on this provider. Capabilities vary per model, so re-run it
                  after changing the model.
                </div>
                {editingExisting?.capabilities?.testedAt && (
                  <div className="jf-aisettings__capchips">
                    <span className="jf-aisettings__capchips-title">
                      Last tested {new Date(editingExisting.capabilities.testedAt).toLocaleString()}:
                    </span>
                    <CapabilityChip label="streaming" value={editingExisting.capabilities.streaming} />
                    <CapabilityChip label="tool calling" value={editingExisting.capabilities.toolCalling} />
                    <CapabilityChip label="multi-round" value={editingExisting.capabilities.multiRoundTools} />
                    <CapabilityChip label="usage" value={editingExisting.capabilities.usageReporting} />
                    <CapabilityChip label="agent-ready" value={editingExisting.capabilities.agentCompatible} />
                  </div>
                )}
                <div>
                  <button
                    type="button"
                    className="jf-btn"
                    disabled={compatTestingProviderId !== null}
                    onClick={() => void runCompatibilityTest(form.id!)}
                  >
                    {compatTestingProviderId === form.id ? (
                      <Loader2 size={13} strokeWidth={2} className="jf-agent__spin" />
                    ) : (
                      <FlaskConical size={13} strokeWidth={2} />
                    )}{" "}
                    {compatTestingProviderId === form.id ? "Testing…" : "Run Agent compatibility test"}
                  </button>
                </div>
                {compatReport && compatReport.providerId === form.id && (
                  <div className={"jf-aisettings__compat jf-aisettings__compat--" + compatReport.verdict}>
                    <div className="jf-aisettings__compat-summary">{compatReport.summary}</div>
                    <ul className="jf-aisettings__compat-probes">
                      {compatReport.probes.map(probe => (
                        <li key={probe.id}>
                          <span className={"jf-aisettings__probe jf-aisettings__probe--" + probe.status}>
                            {probe.status === "pass" ? "✓" : probe.status === "fail" ? "✗" : probe.status === "inconclusive" ? "?" : "–"}
                          </span>{" "}
                          <strong>{probe.label}</strong> — {probe.detail}
                          {probe.latencyMs !== undefined ? ` (${probe.latencyMs} ms)` : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            ) : (
              <div className="jf-form__hint">Save the provider first, then run the compatibility test against the saved configuration.</div>
            )}
          </div>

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

          <ReliabilitySettingsSection />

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


function CapabilityChip({ label, value }: { label: string; value?: boolean }) {
  const text = value === true ? "yes" : value === false ? "no" : "unknown";
  const cls = value === true ? "jf-pill jf-pill--on" : value === false ? "jf-pill jf-pill--off" : "jf-pill";
  return (
    <span className={cls} title={`${label}: ${text}`}>
      {label}: {text}
    </span>
  );
}

/** Numeric field that commits on blur/Enter (settings persist immediately). */
function NumField(props: {
  id: string;
  label: string;
  value: number;
  onCommit(value: number): void;
  hint?: string;
  min?: number;
}) {
  const [text, setText] = useState(String(props.value));
  useEffect(() => {
    setText(String(props.value));
  }, [props.value]);
  const commit = () => {
    const parsed = Number(text);
    if (Number.isFinite(parsed)) props.onCommit(parsed);
    else setText(String(props.value));
  };
  return (
    <div className="jf-form__row">
      <label htmlFor={props.id}>{props.label}</label>
      <input
        id={props.id}
        className="jf-input"
        value={text}
        inputMode="numeric"
        onChange={e => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === "Enter") commit();
        }}
      />
      {props.hint && <span className="jf-form__hint">{props.hint}</span>}
    </div>
  );
}

function CheckRow(props: {
  id: string;
  label: string;
  checked: boolean;
  onChange(checked: boolean): void;
  hint?: string;
}) {
  return (
    <div className="jf-form__row jf-form__row--wide">
      <label className="jf-aisettings__check" htmlFor={props.id}>
        <input id={props.id} type="checkbox" checked={props.checked} onChange={e => props.onChange(e.target.checked)} /> {props.label}
      </label>
      {props.hint && <span className="jf-form__hint">{props.hint}</span>}
    </div>
  );
}

/**
 * AI Reliability settings (0.5.0): central scheduling, retry policy,
 * context management and token budgets. Conservative defaults; every
 * request - chat, tool rounds, tests - goes through this one layer.
 * Retries always reuse the same provider/model/credentials/proxy.
 */
function ReliabilitySettingsSection() {
  const settings = useReliabilityStore(s => s.settings);
  const setSettings = useReliabilityStore(s => s.setSettings);
  const save = (patch: Partial<ReliabilitySettings>) => void setSettings(patch);

  return (
    <div className="jf-aisettings__safety jf-aisettings__reliability">
      <div className="jf-aisettings__safety-head">
        <Gauge size={13} strokeWidth={2} /> AI Reliability
      </div>
      <div className="jf-form__hint">
        One scheduler and one retry policy serve every provider, conversation and agent task. Automatic retries reuse
        the exact same provider, model, API key and proxy - JsonForge never falls back to another provider or switches
        models to dodge a rate limit.
      </div>

      <div className="jf-aisettings__reliability-sub">Scheduling</div>
      <div className="jf-form jf-form--grid">
        <div className="jf-form__row">
          <label htmlFor="rel-mode">Concurrency</label>
          <select
            id="rel-mode"
            className="jf-input"
            value={settings.concurrencyMode}
            onChange={e => save({ concurrencyMode: e.target.value as ReliabilitySettings["concurrencyMode"] })}
          >
            <option value="auto">Auto (adaptive - recommended)</option>
            <option value="manual">Manual (fixed limit)</option>
          </select>
          <span className="jf-form__hint">
            Auto starts conservatively and adapts from observed successes and throttling. Manual pins a fixed maximum.
          </span>
        </div>
        <NumField
          id="rel-manual-max"
          label="Manual max concurrent / provider account"
          value={settings.manualMaxConcurrent}
          onCommit={v => save({ manualMaxConcurrent: Math.round(v) })}
        />
        <NumField
          id="rel-auto-max"
          label="Auto ceiling / provider account"
          value={settings.autoMaxConcurrent}
          onCommit={v => save({ autoMaxConcurrent: Math.round(v) })}
          hint="Adaptive concurrency never exceeds this."
        />
        <NumField
          id="rel-global-max"
          label="Global max concurrent (all providers)"
          value={settings.globalMaxConcurrent}
          onCommit={v => save({ globalMaxConcurrent: Math.round(v) })}
        />
        <NumField
          id="rel-queue-timeout"
          label="Queue wait limit (ms)"
          value={settings.queueTimeoutMs}
          onCommit={v => save({ queueTimeoutMs: Math.round(v) })}
          hint="A queued request waits at most this long, then fails with a clear message."
        />
      </div>

      <div className="jf-aisettings__reliability-sub">Automatic retry</div>
      <div className="jf-form jf-form--grid">
        <CheckRow
          id="rel-retry-enabled"
          label="Retry temporary failures automatically"
          checked={settings.autoRetryEnabled}
          onChange={v => save({ autoRetryEnabled: v })}
          hint="Only safe failures retry (throttling, server/network errors before anything streamed). Billing, auth and malformed-request errors never auto-retry."
        />
        <NumField id="rel-max-attempts" label="Max attempts (incl. first)" value={settings.maxAttempts} onCommit={v => save({ maxAttempts: Math.round(v) })} />
        <NumField id="rel-base-delay" label="First retry delay (ms)" value={settings.retryBaseDelayMs} onCommit={v => save({ retryBaseDelayMs: Math.round(v) })} />
        <NumField id="rel-max-delay" label="Max retry delay (ms)" value={settings.retryMaxDelayMs} onCommit={v => save({ retryMaxDelayMs: Math.round(v) })} />
        <NumField
          id="rel-defer"
          label="Defer waits longer than (ms)"
          value={settings.deferAfterMs}
          onCommit={v => save({ deferAfterMs: Math.round(v) })}
          hint="Provider-requested waits beyond this are not slept through; you get a manual Retry with the expected time."
        />
      </div>

      <div className="jf-aisettings__reliability-sub">Context & agent limits</div>
      <div className="jf-form jf-form--grid">
        <CheckRow
          id="rel-compact"
          label="Compact long conversations automatically"
          checked={settings.contextCompactionEnabled}
          onChange={v => save({ contextCompactionEnabled: v })}
          hint="Older history is folded into a digest note past the threshold; instructions and recent work are preserved."
        />
        <NumField
          id="rel-compact-at"
          label="Compact at ~tokens"
          value={settings.contextCompactAtTokens}
          onCommit={v => save({ contextCompactAtTokens: Math.round(v) })}
        />
        <NumField
          id="rel-ctx-warn"
          label="Context warning at ~tokens"
          value={settings.contextWarningTokens}
          onCommit={v => save({ contextWarningTokens: Math.round(v) })}
        />
        <NumField id="rel-max-turns" label="Max agent turns per task" value={settings.maxTurns} onCommit={v => save({ maxTurns: Math.round(v) })} />
        <NumField
          id="rel-max-tools"
          label="Max tool calls per task"
          value={settings.maxToolCallsPerTask}
          onCommit={v => save({ maxToolCallsPerTask: Math.round(v) })}
        />
      </div>

      <div className="jf-aisettings__reliability-sub">Token budgets (0 = unlimited)</div>
      <div className="jf-form jf-form--grid">
        <NumField
          id="rel-task-budget"
          label="Per-task token budget"
          value={settings.taskTokenBudget}
          onCommit={v => save({ taskTokenBudget: Math.round(v) })}
          hint="Counts provider-confirmed usage where available, otherwise labelled estimates."
        />
        <NumField id="rel-daily-budget" label="Daily token budget" value={settings.dailyTokenBudget} onCommit={v => save({ dailyTokenBudget: Math.round(v) })} />
        <NumField
          id="rel-budget-warn"
          label="Budget warning at (% of budget)"
          value={Math.round(settings.budgetWarningRatio * 100)}
          onCommit={v => save({ budgetWarningRatio: v / 100 })}
        />
      </div>
    </div>
  );
}
