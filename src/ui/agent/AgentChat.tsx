import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  RefreshCw,
  Send,
  Activity,
  ClipboardCopy,
  Settings,
  ShieldAlert,
  Square,
  Trash2,
  X,
  XCircle
} from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useAgentStore } from "../../state/agentStore";
import { AiMessage, AiToolCall } from "../../core/ai/types";
import { summarizeArguments } from "../../core/ai/AgentService";
import { summarizeToolResult } from "../../core/ai/toolSummaries";
import { useUiStore } from "../../state/uiStore";
import { buildSafeDiagnostics, useReliabilityStore } from "../../state/reliabilityStore";
import { ProviderHealthPanel, providerErrorCategoryLabel } from "./ProviderHealthPanel";

interface Props {
  onOpenSettings(): void;
  /** "dock" keeps the compact panel header; "workspace" is the full-screen AI workspace chat. */
  variant?: "dock" | "workspace";
  /** Controlled draft (workspace hero chips write into it); omit for internal state. */
  draft?: string;
  onDraftChange?(draft: string): void;
}

interface HistoryAction {
  id: string;
  name: string;
  argsSummary: string;
  args: Record<string, unknown>;
  status: "pending" | "ok" | "error";
  summary?: string;
  error?: string;
  resultData?: unknown;
}

export function AgentChat({ onOpenSettings, variant = "dock", draft: controlledDraft, onDraftChange }: Props) {
  const showWorkspace = useUiStore(s => s.showWorkspace);
  const snapshot = useAgentStore(s => s.snapshot);
  const providers = useAgentStore(s => s.providers);
  const activeProviderId = useAgentStore(s => s.activeProviderId);
  const initialized = useAgentStore(s => s.initialized);
  const providerError = useAgentStore(s => s.providerError);
  const send = useAgentStore(s => s.send);
  const retry = useAgentStore(s => s.retry);
  const cancel = useAgentStore(s => s.cancel);
  const resolveApproval = useAgentStore(s => s.resolveApproval);
  const newConversation = useAgentStore(s => s.newConversation);
  const clearConversation = useAgentStore(s => s.clearConversation);
  const init = useAgentStore(s => s.init);
  const clearProviderMessage = useAgentStore(s => s.clearProviderMessage);
  const reliabilityInit = useReliabilityStore(s => s.init);
  const reliabilitySettings = useReliabilityStore(s => s.settings);
  const reliabilitySnapshot = useReliabilityStore(s => s.snapshot);
  const reliabilityHistory = useReliabilityStore(s => s.history);

  const [internalDraft, setInternalDraft] = useState("");
  const draft = controlledDraft ?? internalDraft;
  const setDraft = (value: string) => {
    setInternalDraft(value);
    onDraftChange?.(value);
  };
  const [showSessions, setShowSessions] = useState(false);
  const [showHealth, setShowHealth] = useState(false);
  const [diagCopied, setDiagCopied] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [timelineOpen, setTimelineOpen] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void init();
    void reliabilityInit();
  }, [init, reliabilityInit]);

  const running = snapshot.status !== "idle";
  const activeProvider = useMemo(
    () => providers.find(provider => provider.id === activeProviderId) ?? null,
    [providers, activeProviderId]
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Follow the output while streaming, unless the user scrolled up.
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (nearBottom || running) el.scrollTop = el.scrollHeight;
  }, [snapshot.session?.messages.length, snapshot.streamingText, snapshot.activities.length, running]);

  const submit = async () => {
    const text = draft.trim();
    if (!text || running) return;
    setDraft("");
    await send(text);
  };

  const messages = snapshot.session?.messages ?? [];

  const toggleCollapsed = (id: string) => {
    setCollapsed(prev => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className={"jf-agent jf-agent--" + variant}>
      {variant === "dock" && (
      <div className="jf-agent__header">
        <div className="jf-agent__title">
          <Bot size={14} strokeWidth={2} className="jf-agent__title-icon" />
          <span>AI Agent</span>
          <ConnectionBadge
            running={running}
            hasProvider={Boolean(activeProvider)}
            hasKey={Boolean(activeProvider?.hasApiKey)}
            error={snapshot.error ?? providerError}
          />
        </div>
        {providers.length > 0 ? (
          <select
            className="jf-agent__provider-select"
            value={activeProviderId ?? ""}
            title={activeProvider ? `${activeProvider.name} · ${activeProvider.baseUrl}${activeProvider.proxyUrl ? ` · proxy ${activeProvider.proxyUrl}` : ""}` : "No provider configured"}
            aria-label="AI provider"
            onChange={e => void useAgentStore.getState().selectProvider(e.target.value || null)}
          >
            {providers.map(provider => (
              <option key={provider.id} value={provider.id}>
                {provider.name} · {provider.model || "(no model)"}
              </option>
            ))}
          </select>
        ) : (
          <div className="jf-agent__model" title="No provider configured">
            No provider
          </div>
        )}
        <div className="jf-agent__actions">
          <button type="button" className="jf-icon-btn" title="New conversation" onClick={newConversation} disabled={running}>
            <MessageSquarePlus size={14} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="jf-icon-btn"
            title="Clear conversation"
            onClick={() => {
              clearConversation();
              clearProviderMessage();
            }}
            disabled={running || messages.length === 0}
          >
            <Trash2 size={14} strokeWidth={2} />
          </button>
          <div className="jf-agent__sessions">
            <button
              type="button"
              className="jf-icon-btn"
              title="Conversations"
              onClick={() => setShowSessions(v => !v)}
              disabled={running || snapshot.sessions.length <= 1}
            >
              <ChevronDown size={14} strokeWidth={2} />
            </button>
            {showSessions && snapshot.sessions.length > 1 && (
              <div className="jf-agent__sessions-menu">
                {snapshot.sessions.map(session => (
                  <button
                    key={session.id}
                    type="button"
                    className={
                      "jf-agent__session-item" + (session.id === snapshot.session?.id ? " jf-agent__session-item--active" : "")
                    }
                    onClick={() => {
                      useAgentStore.getState().selectConversation(session.id);
                      setShowSessions(false);
                    }}
                  >
                    <span>{session.title}</span>
                    <span className="jf-agent__session-count">{session.messages.length}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <button type="button" className="jf-icon-btn" title="AI provider settings" onClick={onOpenSettings}>
            <Settings size={14} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="jf-icon-btn"
            title="Open the AI workspace"
            onClick={() => showWorkspace()}
          >
            <Maximize2 size={14} strokeWidth={2} />
          </button>
        </div>
      </div>
      )}

      {initialized && !activeProvider && (
        <div className="jf-agent__notice">
          <AlertTriangle size={13} strokeWidth={2} />
          <div>
            <strong>No AI provider configured.</strong> Add an OpenAI-compatible endpoint (OpenAI, OpenRouter, Ollama, LM Studio, ...) in the settings.
            <button type="button" className="jf-btn jf-btn--primary jf-agent__notice-btn" onClick={onOpenSettings}>
              Configure provider
            </button>
          </div>
        </div>
      )}

      {activeProvider && !activeProvider.hasApiKey && (
        <div className="jf-agent__notice jf-agent__notice--warn">
          <AlertTriangle size={13} strokeWidth={2} />
          <div>
            <strong>No API key saved for “{activeProvider.name}”.</strong> Requests will fail until one is added.
            <button type="button" className="jf-btn jf-agent__notice-btn" onClick={onOpenSettings}>
              Add API key
            </button>
          </div>
        </div>
      )}

      {providerError && (
        <div className="jf-agent__notice jf-agent__notice--error">
          <XCircle size={13} strokeWidth={2} />
          <div>
            <strong>Provider error:</strong> {providerError}
            <button type="button" className="jf-icon-btn" onClick={clearProviderMessage} title="Dismiss">
              <X size={12} strokeWidth={2} />
            </button>
          </div>
        </div>
      )}

      <div className="jf-agent__messages" ref={scrollRef}>
        {messages.length === 0 && !running && variant === "workspace" && (
          <div className="jf-agent__hero">
            <div className="jf-agent__hero-icon">
              <Bot size={30} strokeWidth={1.5} />
            </div>
            <h1 className="jf-agent__hero-title">What are we building today?</h1>
            <p className="jf-agent__hero-sub">
              Describe the Minecraft Bedrock UI you want. The agent creates the project, picks a template,
              builds the elements, configures properties, bindings and textures — everything is undoable.
            </p>
            <div className="jf-agent__examples">
              {[
                "Create a professional Minecraft Bedrock Score HUD project with a beautiful scoreboard sidebar showing player statistics, coins and kills",
                "Make a 27-slot inventory grid with a dark background",
                "Create a dialog panel with a title and a close button",
                "List the elements in this project and their sizes"
              ].map(example => (
                <button key={example} type="button" className="jf-agent__example" onClick={() => setDraft(example)}>
                  {example}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.length === 0 && !running && variant !== "workspace" && (
          <div className="jf-agent__empty">
            <Bot size={26} strokeWidth={1.5} />
            <p>Ask the agent to build or change the current project. It edits the real project through tools, and everything is undoable.</p>
            <div className="jf-agent__examples">
              {[
                "Create a dialog panel with a title and a close button",
                "Make a 27-slot inventory grid with a dark background",
                "List the elements in this project and their sizes",
                "Export the current screen as JSON UI"
              ].map(example => (
                <button key={example} type="button" className="jf-agent__example" onClick={() => setDraft(example)}>
                  {example}
                </button>
              ))}
            </div>
          </div>
        )}

        {renderHistory(messages, collapsed, toggleCollapsed)}

        {running && (
          <div className="jf-agent__live">
            {snapshot.streamingText && (
              <div className="jf-agent__bubble jf-agent__bubble--assistant">
                {renderText(snapshot.streamingText)}
                <span className="jf-agent__cursor" />
              </div>
            )}
            {snapshot.activities.length > 0 && (
              <div className="jf-agent__timeline">
                <button
                  type="button"
                  className="jf-agent__timeline-head"
                  onClick={() => setTimelineOpen(v => !v)}
                  aria-expanded={timelineOpen}
                >
                  {timelineOpen ? <ChevronDown size={12} strokeWidth={2} /> : <ChevronRight size={12} strokeWidth={2} />}
                  <span>Execution timeline</span>
                  <span className="jf-agent__timeline-count">
                    {snapshot.activities.filter(a => a.status === "ok").length}/{snapshot.activities.length} steps
                    {snapshot.iteration > 0 ? ` · step ${snapshot.iteration}/${snapshot.maxIterations}` : ""}
                  </span>
                </button>
                {timelineOpen && (
                  <div className="jf-agent__activities">
                    {snapshot.activities.map(activity => (
                      <div key={activity.id} className={"jf-agent__activity jf-agent__activity--" + activity.status}>
                        <StatusIcon status={activity.status} />
                        <code className="jf-agent__activity-name">{activity.name}</code>
                        <span className="jf-agent__activity-args">{activity.argsSummary}</span>
                        {activity.summary && <span className="jf-agent__activity-summary">{activity.summary}</span>}
                        {activity.error && <span className="jf-agent__activity-error">{activity.error}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {!snapshot.streamingText && snapshot.activities.length === 0 && (
              <div className="jf-agent__thinking">
                <Loader2 size={13} strokeWidth={2} className="jf-agent__spin" />
                <span>{snapshot.statusLine ?? "Thinking..."}</span>
              </div>
            )}
          </div>
        )}

        {snapshot.pendingApproval && (
          <div
            className={
              "jf-agent__approval" + (snapshot.pendingApproval.destructive ? " jf-agent__approval--destructive" : "")
            }
            role="alertdialog"
            aria-label="Approve tool call"
          >
            <ShieldAlert size={14} strokeWidth={2} />
            <div className="jf-agent__approval-body">
              <div className="jf-agent__approval-title">
                {snapshot.pendingApproval.destructive
                  ? `Approve destructive operation: ${snapshot.pendingApproval.name}?`
                  : `Approve tool call: ${snapshot.pendingApproval.name}?`}
              </div>
              <code className="jf-agent__approval-call">
                {snapshot.pendingApproval.name}(
                {snapshot.pendingApproval.targetSummary ?? summarizeArguments(snapshot.pendingApproval.args)})
              </code>
              {snapshot.pendingApproval.destructive && snapshot.pendingApproval.targetSummary && (
                <div className="jf-agent__approval-target">
                  Affects: <strong>{snapshot.pendingApproval.targetSummary}</strong>
                </div>
              )}
              <div className="jf-agent__approval-desc">{snapshot.pendingApproval.description}</div>
            </div>
            <div className="jf-agent__approval-actions">
              <button type="button" className="jf-btn jf-btn--primary" onClick={() => resolveApproval(true)}>
                <Check size={13} strokeWidth={2} /> Allow
              </button>
              <button type="button" className="jf-btn" onClick={() => resolveApproval(false)}>
                <X size={13} strokeWidth={2} /> Deny
              </button>
            </div>
          </div>
        )}

        {(snapshot.error || (!running && messages.length > 0)) && snapshot.error && (
          <div className="jf-agent__error">
            <AlertTriangle size={14} strokeWidth={2} />
            <div>
              <div>{snapshot.error}</div>
              <div className="jf-agent__error-meta">
                {providerErrorCategoryLabel(snapshot.errorCategory)}
                {activeProvider ? ` · ${activeProvider.name} · ${activeProvider.model}` : ""}
                {snapshot.errorCategory === "billing"
                  ? " · Retrying won't help until billing/balance is fixed."
                  : snapshot.errorCategory === "auth"
                    ? " · Update the API key in AI settings."
                    : snapshot.errorCategory === "throttled"
                      ? " · Automatic retries already waited; Retry runs the same provider/model again."
                      : ""}
              </div>
              <span className="jf-agent__error-actions">
                <button type="button" className="jf-btn jf-agent__retry" onClick={() => void retry()} disabled={running}>
                  <RefreshCw size={12} strokeWidth={2} /> Retry
                </button>
                <button
                  type="button"
                  className="jf-btn jf-btn--ghost jf-agent__retry"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(
                        buildSafeDiagnostics({
                          settings: reliabilitySettings,
                          snapshot: reliabilitySnapshot,
                          history: reliabilityHistory
                        })
                      );
                      setDiagCopied(true);
                      setTimeout(() => setDiagCopied(false), 2000);
                    } catch {
                      /* clipboard unavailable */
                    }
                  }}
                  title="Copy redacted diagnostics (no API keys, no prompts)"
                >
                  <ClipboardCopy size={12} strokeWidth={2} /> {diagCopied ? "Copied" : "Copy safe diagnostics"}
                </button>
              </span>
            </div>
          </div>
        )}
      </div>

      {showHealth && <ProviderHealthPanel />}

      <div className="jf-agent__composer">
        <textarea
          ref={inputRef}
          className="jf-agent__input"
          placeholder={
            activeProvider
              ? "Describe what to build or change… (Enter to send, Shift+Enter for a new line)"
              : "Configure an AI provider to start…"
          }
          value={draft}
          rows={2}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          disabled={running}
        />
        <div className="jf-agent__composer-actions">
          <span className="jf-agent__status-line">
            {snapshot.statusLine ?? (snapshot.status === "idle" ? "Ready" : "")}
            {running && snapshot.iteration > 0 ? ` · step ${snapshot.iteration}/${snapshot.maxIterations}` : ""}
            {snapshot.contextTokens > 0 && (
              <span
                className={
                  "jf-agent__context-tokens" +
                  (snapshot.contextTokens >= reliabilitySettings.contextWarningTokens ? " jf-agent__context-tokens--warn" : "")
                }
                title={`Estimated context size of the last request (~${snapshot.contextTokens.toLocaleString()} tokens). Older history is compacted automatically past the configured threshold.`}
              >
                {" "}
                · ~{snapshot.contextTokens.toLocaleString()} ctx tokens
              </span>
            )}
          </span>
          <button
            type="button"
            className="jf-btn jf-btn--ghost jf-agent__health-toggle"
            onClick={() => setShowHealth(prev => !prev)}
            aria-pressed={showHealth}
            title="Provider health, queue and usage"
          >
            <Activity size={12} strokeWidth={2} /> Health
          </button>
          {running ? (
            <button type="button" className="jf-btn jf-agent__stop" onClick={cancel} title="Stop generation">
              <Square size={12} strokeWidth={2} fill="currentColor" /> Stop
            </button>
          ) : (
            <button
              type="button"
              className="jf-btn jf-btn--primary"
              onClick={() => void submit()}
              disabled={!draft.trim() || !activeProvider}
              title="Send"
            >
              <Send size={12} strokeWidth={2} /> Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ConnectionBadge({
  running,
  hasProvider,
  hasKey,
  error
}: {
  running: boolean;
  hasProvider: boolean;
  hasKey: boolean;
  error: string | null;
}) {
  if (running) {
    return (
      <span className="jf-agent__badge jf-agent__badge--busy">
        <Loader2 size={10} strokeWidth={2} className="jf-agent__spin" /> working
      </span>
    );
  }
  if (error) {
    return (
      <span className="jf-agent__badge jf-agent__badge--error">
        <Circle size={8} strokeWidth={3} fill="currentColor" /> error
      </span>
    );
  }
  if (!hasProvider) {
    return (
      <span className="jf-agent__badge jf-agent__badge--idle">
        <Circle size={8} strokeWidth={3} fill="currentColor" /> offline
      </span>
    );
  }
  if (!hasKey) {
    return (
      <span className="jf-agent__badge jf-agent__badge--idle">
        <Circle size={8} strokeWidth={3} fill="currentColor" /> no key
      </span>
    );
  }
  return (
    <span className="jf-agent__badge jf-agent__badge--ok">
      <Circle size={8} strokeWidth={3} fill="currentColor" /> connected
    </span>
  );
}

function StatusIcon({ status }: { status: string }) {
  if (status === "running" || status === "awaiting-approval") {
    return <Loader2 size={12} strokeWidth={2} className="jf-agent__spin" />;
  }
  if (status === "ok") return <Check size={12} strokeWidth={2.5} className="jf-agent__ok" />;
  if (status === "denied") return <ShieldAlert size={12} strokeWidth={2} className="jf-agent__err" />;
  return <XCircle size={12} strokeWidth={2} className="jf-agent__err" />;
}

/** Renders the persisted conversation, pairing tool results with their calls. */
function renderHistory(
  messages: AiMessage[],
  collapsed: Record<string, boolean>,
  toggle: (id: string) => void
): ReactElement[] {
  const out: ReactElement[] = [];
  let pendingActions: HistoryAction[] = [];

  const flushActions = (keyPrefix: string) => {
    if (pendingActions.length === 0) return;
    const actions = pendingActions;
    pendingActions = [];
    out.push(
      <div key={keyPrefix + "-actions"} className="jf-agent__activities">
        {actions.map(action => {
          const isCollapsed = collapsed[action.id] !== false;
          const hasDetail = Boolean(action.error) || action.status === "ok";
          return (
            <div key={action.id} className={"jf-agent__activity jf-agent__activity--" + action.status}>
              <button
                type="button"
                className="jf-agent__activity-toggle"
                onClick={() => hasDetail && toggle(action.id)}
                title={hasDetail ? "Show tool result" : ""}
              >
                {hasDetail ? (
                  isCollapsed ? (
                    <ChevronRight size={12} strokeWidth={2} />
                  ) : (
                    <ChevronDown size={12} strokeWidth={2} />
                  )
                ) : (
                  <span className="jf-agent__activity-spacer" />
                )}
                <StatusIcon status={action.status} />
              </button>
              <code className="jf-agent__activity-name">{action.name}</code>
              <span className="jf-agent__activity-args">{action.argsSummary}</span>
              {action.error ? (
                <span className="jf-agent__activity-error">{action.error}</span>
              ) : (
                action.summary && <span className="jf-agent__activity-summary">{action.summary}</span>
              )}
              {!isCollapsed && hasDetail && (
                <pre className="jf-agent__activity-detail">
                  {action.error ? action.error : JSON.stringify(action.resultData, null, 2)}
                </pre>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  messages.forEach((message, index) => {
    if (message.role === "user") {
      flushActions(`u${index}`);
      out.push(
        <div key={`m${index}`} className="jf-agent__bubble jf-agent__bubble--user">
          {renderText(message.content ?? "")}
        </div>
      );
      return;
    }
    if (message.role === "assistant") {
      if (message.content && message.content.trim().length > 0) {
        flushActions(`a${index}`);
        out.push(
          <div key={`m${index}`} className="jf-agent__bubble jf-agent__bubble--assistant">
            {renderText(message.content)}
          </div>
        );
      }
      for (const call of message.toolCalls ?? []) {
        pendingActions.push({
          id: call.id,
          name: call.name,
          args: asArgs(call),
          argsSummary: summarizeArguments(call.arguments),
          status: "pending"
        });
      }
      return;
    }
    if (message.role === "tool") {
      const action = pendingActions.find(item => item.id === message.toolCallId);
      const parsed = parseToolContent(message.content);
      if (action) {
        action.status = parsed.ok ? "ok" : "error";
        action.error = parsed.ok ? undefined : parsed.error;
        if (parsed.ok) {
          action.resultData = parsed.data;
          action.summary = summarizeToolResult(action.name, action.args, { ok: true, data: parsed.data });
        }
      } else {
        out.push(
          <div key={`m${index}`} className="jf-agent__activities">
            <div className={"jf-agent__activity jf-agent__activity--" + (parsed.ok ? "ok" : "error")}>
              <StatusIcon status={parsed.ok ? "ok" : "error"} />
              <code className="jf-agent__activity-name">{message.name ?? "tool"}</code>
              {parsed.ok ? null : <span className="jf-agent__activity-error">{parsed.error}</span>}
            </div>
          </div>
        );
      }
    }
  });
  flushActions("end");
  return out;
}

function asArgs(call: AiToolCall): Record<string, unknown> {
  return call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
    ? (call.arguments as Record<string, unknown>)
    : {};
}

function parseToolContent(
  content: string | null
): { ok: true; data: unknown } | { ok: false; error: string } {
  if (!content) return { ok: false, error: "Empty tool result" };
  try {
    const parsed = JSON.parse(content) as { ok?: boolean; result?: unknown; error?: string };
    if (parsed.ok) return { ok: true, data: parsed.result };
    return { ok: false, error: parsed.error ?? "Tool failed" };
  } catch {
    return { ok: false, error: content.slice(0, 200) };
  }
}

/** Very small text renderer: paragraphs, inline code and fenced code blocks. */
function renderText(text: string): ReactElement[] {
  const parts = text.split(/```/);
  return parts.map((part, index) => {
    if (index % 2 === 1) {
      const trimmed = part.replace(/^[a-zA-Z0-9_-]*\n/, "");
      return (
        <pre key={index} className="jf-agent__code">
          {trimmed}
        </pre>
      );
    }
    const blocks = part.split(/\n{2,}/).filter(block => block.trim().length > 0);
    return (
      <div key={index} className="jf-agent__text">
        {blocks.map((block, blockIndex) => (
          <p key={blockIndex}>{renderInline(block)}</p>
        ))}
      </div>
    );
  });
}

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const regex = /`([^`]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    out.push(
      <code key={match.index} className="jf-agent__inline-code">
        {match[1]}
      </code>
    );
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
