/**
 * The AI-first startup/workspace screen.
 *
 * JsonForge opens here: chat is available immediately with no project open,
 * provider/model selection and connection/proxy status are visible, sidebar
 * covers conversations, project templates, recent projects and settings.
 * Creating/opening a project switches to the editor automatically (the
 * conversation stays alive in the docked agent panel); the classic welcome
 * screen remains one click away under "Templates & recent projects".
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Bot,
  FolderOpen,
  Hammer,
  LayoutGrid,
  MessageSquarePlus,
  MousePointer2,
  Settings,
  X
} from "lucide-react";
import { Container } from "../../core/di/Container";
import { ProjectService, ProjectSnapshot } from "../../core/services/ProjectService";
import { PersistenceService } from "../../core/services/PersistenceService";
import { TemplateRegistry } from "../../core/services/templates/ProjectTemplates";
import { nanoid } from "nanoid";
import { useAgentStore } from "../../state/agentStore";
import { useUiStore } from "../../state/uiStore";
import { AgentChat, ConnectionBadge } from "../agent/AgentChat";
import { NotificationCenter } from "../notifications/NotificationCenter";
import { WelcomeScreen } from "../welcome/WelcomeScreen";
import { version as APP_VERSION } from "../../../package.json";

interface Props {
  hasProject: boolean;
  onOpenSettings(): void;
}

interface RecentEntry {
  id: string;
  name: string;
  updatedAt: number;
}

export function AgentWorkspace({ hasProject, onOpenSettings }: Props) {
  const snapshot = useAgentStore(s => s.snapshot);
  const providers = useAgentStore(s => s.providers);
  const activeProviderId = useAgentStore(s => s.activeProviderId);
  const selectProvider = useAgentStore(s => s.selectProvider);
  const newConversation = useAgentStore(s => s.newConversation);
  const selectConversation = useAgentStore(s => s.selectConversation);
  const init = useAgentStore(s => s.init);
  const showEditor = useUiStore(s => s.showEditor);

  const [draft, setDraft] = useState("");
  const [showProjects, setShowProjects] = useState(false);
  const [recents, setRecents] = useState<RecentEntry[]>([]);

  useEffect(() => {
    void init();
  }, [init]);

  const loadRecents = useCallback(async () => {
    try {
      const persistence = Container.resolve<PersistenceService>(PersistenceService.NAME);
      const all = await persistence.listProjects();
      setRecents(
        all
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, 8)
          .map(p => ({ id: p.id, name: p.name, updatedAt: p.updatedAt }))
      );
    } catch {
      setRecents([]);
    }
  }, []);

  useEffect(() => {
    void loadRecents();
  }, [loadRecents, hasProject]);

  const activeProvider = useMemo(
    () => providers.find(provider => provider.id === activeProviderId) ?? null,
    [providers, activeProviderId]
  );
  const running = snapshot.status !== "idle";

  const createFromTemplate = (templateId: string) => {
    const info = TemplateRegistry.get(templateId);
    if (!info) return;
    const root = info.build();
    Container.resolve<ProjectService>(ProjectService.NAME).set(
      {
        id: nanoid(12),
        name: info.suggestedName,
        namespace: info.suggestedNamespace,
        rootId: root.id,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      root
    );
    // project:changed switches the shell to the editor (see App).
  };

  const openRecent = async (id: string) => {
    try {
      const persistence = Container.resolve<PersistenceService>(PersistenceService.NAME);
      const row = await persistence.getProject(id);
      if (!row) return;
      Container.resolve<ProjectService>(ProjectService.NAME).load(row.data as ProjectSnapshot);
    } catch {
      /* storage unavailable */
    }
  };

  return (
    <div className="jf-workspace">
      <header className="jf-workspace__header">
        <div className="jf-workspace__brand">
          <span className="jf-workspace__logo-tile">
            <Hammer size={16} strokeWidth={2.25} className="jf-workspace__logo" />
          </span>
          <span className="jf-workspace__title">JsonForge</span>
          <span className="jf-workspace__version">v{APP_VERSION}</span>
        </div>

        <div className="jf-workspace__view-toggle" role="tablist" aria-label="View">
          <button
            type="button"
            role="tab"
            aria-selected={true}
            className="jf-workspace__view-btn jf-workspace__view-btn--active"
          >
            <Bot size={13} strokeWidth={2} /> Agent Workspace
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={false}
            className="jf-workspace__view-btn"
            onClick={showEditor}
            disabled={!hasProject}
            title={hasProject ? "Open the editor" : "Create or open a project first"}
          >
            <MousePointer2 size={13} strokeWidth={2} /> Editor
          </button>
        </div>

        <div className="jf-workspace__header-right">
          {providers.length > 0 ? (
            <select
              className="jf-workspace__provider-select"
              value={activeProviderId ?? ""}
              aria-label="AI provider"
              title={activeProvider ? `${activeProvider.name} · ${activeProvider.baseUrl}` : "No provider"}
              onChange={e => void selectProvider(e.target.value || null)}
            >
              {providers.map(provider => (
                <option key={provider.id} value={provider.id}>
                  {provider.name} · {provider.model || "(no model)"}
                </option>
              ))}
            </select>
          ) : (
            <span className="jf-workspace__no-provider">No AI provider</span>
          )}
          <ConnectionBadge
            running={running}
            hasProvider={Boolean(activeProvider)}
            hasKey={Boolean(activeProvider?.hasApiKey)}
            error={snapshot.error}
          />
          {activeProvider?.proxyUrl && (
            <span
              className="jf-workspace__proxy-badge"
              title={`Requests go through the configured ${activeProvider.proxyMode} proxy`}
            >
              Proxy: {activeProvider.proxyUrl}
            </span>
          )}
          <NotificationCenter />
          <button type="button" className="jf-icon-btn" title="AI provider settings" onClick={onOpenSettings}>
            <Settings size={15} strokeWidth={2} />
          </button>
        </div>
      </header>

      <div className="jf-workspace__body">
        <aside className="jf-workspace__sidebar">
          <button
            type="button"
            className="jf-btn jf-btn--primary jf-workspace__new-chat"
            onClick={newConversation}
            disabled={running}
          >
            <MessageSquarePlus size={14} strokeWidth={2} /> New conversation
          </button>

          <div className="jf-workspace__section">
            <div className="jf-workspace__section-title">Conversations</div>
            {snapshot.sessions.length === 0 ? (
              <div className="jf-workspace__empty-note">No conversations yet.</div>
            ) : (
              snapshot.sessions.map(session => (
                <button
                  key={session.id}
                  type="button"
                  className={
                    "jf-workspace__session" +
                    (session.id === snapshot.session?.id ? " jf-workspace__session--active" : "")
                  }
                  onClick={() => {
                    selectConversation(session.id);
                    setShowProjects(false);
                  }}
                  disabled={running}
                >
                  <span className="jf-workspace__session-title">{session.title}</span>
                  <span className="jf-workspace__session-count">{session.messages.length}</span>
                </button>
              ))
            )}
          </div>

          <div className="jf-workspace__section">
            <div className="jf-workspace__section-title">Start a project</div>
            {TemplateRegistry.list().map(template => (
              <button
                key={template.id}
                type="button"
                className="jf-workspace__template-row"
                onClick={() => createFromTemplate(template.id)}
                title={template.description}
              >
                <LayoutGrid size={13} strokeWidth={2} />
                <span>{template.title}</span>
              </button>
            ))}
            <button
              type="button"
              className="jf-workspace__template-row jf-workspace__template-row--muted"
              onClick={() => setShowProjects(true)}
            >
              <FolderOpen size={13} strokeWidth={2} />
              <span>Recent projects, import &amp; more…</span>
            </button>
          </div>

          <div className="jf-workspace__section">
            <div className="jf-workspace__section-title">Recent projects</div>
            {recents.length === 0 ? (
              <div className="jf-workspace__empty-note">Nothing saved yet — the agent can save for you.</div>
            ) : (
              recents.map(recent => (
                <button
                  key={recent.id}
                  type="button"
                  className="jf-workspace__recent-row"
                  onClick={() => void openRecent(recent.id)}
                  title={new Date(recent.updatedAt).toLocaleString()}
                >
                  <FolderOpen size={13} strokeWidth={2} />
                  <span className="jf-workspace__recent-name">{recent.name}</span>
                </button>
              ))
            )}
          </div>

          <div className="jf-workspace__sidebar-foot">
            <button type="button" className="jf-btn jf-workspace__settings-btn" onClick={onOpenSettings}>
              <Settings size={13} strokeWidth={2} /> AI settings
            </button>
          </div>
        </aside>

        <main className="jf-workspace__main">
          {showProjects ? (
            <div className="jf-workspace__projects-wrap">
              <button
                type="button"
                className="jf-icon-btn jf-workspace__projects-close"
                title="Back to the agent chat"
                onClick={() => setShowProjects(false)}
              >
                <X size={16} strokeWidth={2} />
              </button>
              <WelcomeScreen
                onEnter={() => {
                  setShowProjects(false);
                  void loadRecents();
                }}
              />
            </div>
          ) : (
            <AgentChat
              variant="workspace"
              onOpenSettings={onOpenSettings}
              draft={draft}
              onDraftChange={setDraft}
            />
          )}
        </main>
      </div>
    </div>
  );
}
