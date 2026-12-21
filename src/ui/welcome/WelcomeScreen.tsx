import { useEffect, useState } from "react";
import {
  ArrowRight,
  ChevronRight,
  Clock,
  FileInput,
  FilePlus2,
  FileText,
  FolderOpen,
  Hammer,
  Home,
  Package
} from "lucide-react";
import { Container } from "../../core/di/Container";
import { ProjectService } from "../../core/services/ProjectService";
import { PersistenceService } from "../../core/services/PersistenceService";
import { FileService } from "../../core/services/FileService";
import { ProjectSerializer } from "../../core/io/ProjectSerializer";
import { JsonUiImporter } from "../../core/io/JsonUiImporter";
import { JfProjectFormat } from "../../core/io/JfProjectFormat";
import { ElementNode } from "../../core/element/ElementNode";
import { TemplateInfo, TemplateRegistry } from "../../core/services/templates/ProjectTemplates";
import { nanoid } from "nanoid";
import { version as APP_VERSION } from "../../../package.json";

interface Props {
  onEnter(): void;
}

interface RecentEntry {
  id: string;
  name: string;
  updatedAt: number;
}

export function WelcomeScreen({ onEnter }: Props) {
  const [recents, setRecents] = useState<RecentEntry[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("untitled_form");
  const [namespace, setNamespace] = useState("custom_namespace");

  useEffect(() => {
    const load = async () => {
      const persistence = Container.resolve<PersistenceService>(PersistenceService.NAME);
      const all = await persistence.listProjects();
      const sorted = all
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 8)
        .map(p => ({ id: p.id, name: p.name, updatedAt: p.updatedAt }));
      setRecents(sorted);
    };
    void load();
  }, []);

  const useTemplate = (template: TemplateInfo) => {
    const project = Container.resolve<ProjectService>(ProjectService.NAME);
    const root = template.build();
    project.set(
      {
        id: nanoid(12),
        name: template.suggestedName,
        namespace: template.suggestedNamespace,
        rootId: root.id,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      root
    );
    onEnter();
  };

  const createCustom = () => {
    Container.resolve<ProjectService>(ProjectService.NAME).createNew(name, namespace);
    onEnter();
  };

  const openRecent = async (id: string) => {
    const persistence = Container.resolve<PersistenceService>(PersistenceService.NAME);
    const row = await persistence.getProject(id);
    if (!row) return;
    const snapshot = row.data as { meta: { id: string; name: string; namespace: string; rootId: string; createdAt: number; updatedAt: number }; root: ReturnType<ElementNode["toData"]> };
    Container.resolve<ProjectService>(ProjectService.NAME).load(snapshot);
    onEnter();
  };

  const openProjectFile = async () => {
    const fileService = Container.resolve<FileService>(FileService.NAME);
    const result = await fileService.openFile([
      { name: "JsonForge Bundle", extensions: ["jfproject"] },
      { name: "JsonForge Outline", extensions: ["jfproj", "json"] }
    ]);
    if (!result) return;
    const looksBundled = result.handle.name.endsWith(".jfproject") || result.content.includes('"format":"jfproject"') || result.content.includes('"format": "jfproject"');
    if (looksBundled) {
      await JfProjectFormat.import(result.content);
    } else {
      const snapshot = ProjectSerializer.fromJson(result.content);
      Container.resolve<ProjectService>(ProjectService.NAME).load(snapshot);
    }
    onEnter();
  };

  const importJsonUi = async () => {
    const fileService = Container.resolve<FileService>(FileService.NAME);
    const result = await fileService.openFile([{ name: "JSON UI", extensions: ["json"] }]);
    if (!result) return;
    const { namespace: ns, root } = new JsonUiImporter().import(result.content);
    Container.resolve<ProjectService>(ProjectService.NAME).set(
      {
        id: nanoid(12),
        name: root.name,
        namespace: ns,
        rootId: root.id,
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      root
    );
    onEnter();
  };

  return (
    <div className="jf-welcome">
      <aside className="jf-welcome__sidebar">
        <div className="jf-welcome__brand">
          <span className="jf-welcome__logo-tile">
            <Hammer size={20} strokeWidth={2.25} className="jf-welcome__logo" />
          </span>
          <div className="jf-welcome__brand-text">
            <div className="jf-welcome__title">JsonForge</div>
            <div className="jf-welcome__subtitle">Bedrock JSON UI editor</div>
          </div>
        </div>

        <nav className="jf-welcome__nav">
          <div className="jf-welcome__nav-caption">Start</div>
          <button
            type="button"
            className={"jf-welcome__nav-btn" + (creating ? "" : " jf-welcome__nav-btn--active")}
            onClick={() => setCreating(false)}
          >
            <Home size={15} strokeWidth={1.75} className="jf-welcome__nav-icon" />
            <span>Home</span>
          </button>
          <button
            type="button"
            className={"jf-welcome__nav-btn" + (creating ? " jf-welcome__nav-btn--active" : "")}
            onClick={() => setCreating(true)}
          >
            <FilePlus2 size={15} strokeWidth={1.75} className="jf-welcome__nav-icon" />
            <span>New Project</span>
            <kbd>Ctrl N</kbd>
          </button>
          <button type="button" className="jf-welcome__nav-btn" onClick={openProjectFile}>
            <FolderOpen size={15} strokeWidth={1.75} className="jf-welcome__nav-icon" />
            <span>Open Project</span>
            <kbd>Ctrl O</kbd>
          </button>
          <button type="button" className="jf-welcome__nav-btn" onClick={importJsonUi}>
            <FileInput size={15} strokeWidth={1.75} className="jf-welcome__nav-icon" />
            <span>Import JSON UI</span>
          </button>
        </nav>

        <div className="jf-welcome__nav">
          <div className="jf-welcome__nav-caption">
            Recent <span>{recents.length}</span>
          </div>
          {recents.length === 0 ? (
            <p className="jf-welcome__nav-empty">Saved projects show up here.</p>
          ) : (
            recents.slice(0, 5).map(entry => (
              <button
                key={entry.id}
                type="button"
                className="jf-welcome__nav-btn jf-welcome__nav-btn--recent"
                title={`${entry.name} · ${formatDate(entry.updatedAt)}`}
                onClick={() => openRecent(entry.id)}
              >
                <Clock size={14} strokeWidth={1.75} className="jf-welcome__nav-icon" />
                <span>{entry.name}</span>
                <ChevronRight size={13} strokeWidth={1.75} className="jf-welcome__nav-go" />
              </button>
            ))
          )}
        </div>

        <div className="jf-welcome__footer">
          <span className="jf-welcome__version">v{APP_VERSION}</span>
          <span className="jf-welcome__tag">client-only</span>
        </div>
      </aside>
      <div className="jf-welcome__main">
        {creating ? (
          <div className="jf-welcome__create">
            <h1>Create new project</h1>
            <p className="jf-welcome__lead">Name your project and namespace, or pick a template below.</p>
            <div className="jf-welcome__create-form">
              <label>
                <span>Project name</span>
                <input className="jf-input" value={name} onChange={e => setName(e.target.value)} />
              </label>
              <label>
                <span>Namespace</span>
                <input className="jf-input" value={namespace} onChange={e => setNamespace(e.target.value)} />
              </label>
              <div className="jf-welcome__create-actions">
                <button type="button" className="jf-btn jf-btn--ghost" onClick={() => setCreating(false)}>Cancel</button>
                <button type="button" className="jf-btn jf-btn--primary" onClick={createCustom}>Create Blank</button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="jf-welcome__hero">
              <span className="jf-welcome__hero-badge">Minecraft Bedrock · JSON UI</span>
              <h1>Build screens the game already understands</h1>
              <p className="jf-welcome__lead">
                Draw the interface, drop in textures, export a ready <code>.mcaddon</code>.
                Start from a template, reopen a recent project or import an existing
                <code>.json</code> file.
              </p>
              <div className="jf-welcome__quick">
                <button type="button" className="jf-quick-card" onClick={() => setCreating(true)}>
                  <FilePlus2 size={16} strokeWidth={1.75} />
                  <span className="jf-quick-card__title">New Project</span>
                  <span className="jf-quick-card__hint">Blank screen, your namespace</span>
                </button>
                <button type="button" className="jf-quick-card" onClick={openProjectFile}>
                  <FolderOpen size={16} strokeWidth={1.75} />
                  <span className="jf-quick-card__title">Open Project</span>
                  <span className="jf-quick-card__hint">.jfproject or outline</span>
                </button>
                <button type="button" className="jf-quick-card" onClick={importJsonUi}>
                  <FileInput size={16} strokeWidth={1.75} />
                  <span className="jf-quick-card__title">Import JSON UI</span>
                  <span className="jf-quick-card__hint">Bring a vanilla file in</span>
                </button>
              </div>
            </div>

            <section className="jf-welcome__section">
              <div className="jf-welcome__section-head">
                <h2>Templates</h2>
                <span>{TemplateRegistry.list().length} starting points</span>
              </div>
              <div className="jf-welcome__template-grid">
                {TemplateRegistry.list().map(template => (
                  <button key={template.id} type="button" className="jf-template-card" onClick={() => useTemplate(template)}>
                    <div className={"jf-template-card__preview jf-template-card__preview--" + template.id}>
                      <Package size={14} strokeWidth={1.75} className="jf-template-card__badge-icon" />
                      <span className="jf-template-card__badge">{template.badge}</span>
                    </div>
                    <div className="jf-template-card__title">{template.title}</div>
                    <div className="jf-template-card__description">{template.description}</div>
                  </button>
                ))}
              </div>
            </section>

            <section className="jf-welcome__section">
              <div className="jf-welcome__section-head">
                <h2>Recent projects</h2>
                <span>{recents.length} saved locally</span>
              </div>
              {recents.length === 0 ? (
                <div className="jf-welcome__empty">
                  No recent projects yet. Save a project once to see it listed here.
                </div>
              ) : (
                <ul className="jf-welcome__recent-list">
                  {recents.map(entry => (
                    <li key={entry.id}>
                      <button type="button" className="jf-recent-row" onClick={() => openRecent(entry.id)}>
                        <FileText size={15} strokeWidth={1.75} className="jf-recent-row__icon" />
                        <span className="jf-recent-row__name">{entry.name}</span>
                        <span className="jf-recent-row__date">{formatDate(entry.updatedAt)}</span>
                        <ArrowRight size={13} strokeWidth={1.75} className="jf-recent-row__go" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

function formatDate(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}
