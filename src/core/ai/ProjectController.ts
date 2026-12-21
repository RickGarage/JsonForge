/**
 * The operations the AI agent may perform on the loaded project.
 *
 * Every mutation goes through `HistoryService` as one command per agent
 * action, so a full agent task is a single Undo step, and then refreshes the
 * Zustand project store so Canvas / Hierarchy / Properties redraw. Nothing
 * here mutates nodes outside a command's apply/revert pair.
 */
import { nanoid } from "nanoid";
import { Container } from "../di/Container";
import { ServiceRegistry } from "../base/ServiceRegistry";
import { ProjectService, ProjectSnapshot } from "../services/ProjectService";
import { HistoryService } from "../services/HistoryService";
import { SelectionService } from "../services/SelectionService";
import { TextureService } from "../services/TextureService";
import { BindingService, BindingDescriptor } from "../services/BindingService";
import { FileService } from "../services/FileService";
import { AddonExportService, AddonExportSettings } from "../services/AddonExportService";
import { ElementRegistry } from "../element/ElementRegistry";
import { ElementNode, ElementNodeData } from "../element/ElementNode";
import { ElementType } from "../element/base/ElementType";
import { PropertyDescriptor, PropertyValue } from "../property/base/PropertyType";
import { PropertySchema } from "../property/PropertySchema";
import { JsonUiExporter } from "../io/JsonUiExporter";
import { JfProjectFormat } from "../io/JfProjectFormat";
import { ProjectSerializer } from "../io/ProjectSerializer";
import { ProjectTemplates, TemplateId, TemplateRegistry } from "../services/templates/ProjectTemplates";
import { PersistenceService } from "../services/PersistenceService";
import { PresetService } from "../services/PresetService";
import { WorldInstallService } from "../services/WorldInstallService";
import { JsonUiImporter } from "../io/JsonUiImporter";
import { NotificationService } from "../notifications/NotificationService";
import { useEditorStore } from "../../state/editorStore";
import { alignEntries, AlignMode } from "../../ui/canvas/alignment";
import { version as APP_VERSION } from "../../../package.json";
import { useProjectStore } from "../../state/projectStore";
import { isAnchorName, isHexColor, validateAgainstSchema } from "./tools/types";

/** Anchor names valid in JSON UI, checked here so the controller is standalone. */
export { ANCHORS } from "./tools/types";

export interface ProjectControllerDeps {
  /** Called after every state change so the renderer store redraws. */
  notify(): void;
}

const defaultDeps: ProjectControllerDeps = {
  notify: () => useProjectStore.getState().refreshFromServices()
};

function base64ToBytes(base64: string): Uint8Array {
  if (typeof atob === "function") {
    return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  }
  return new Uint8Array(Buffer.from(base64, "base64"));
}

export interface PropertyChange {
  key: string;
  value: PropertyValue;
}

export interface CreateElementSpec {
  typeId: string;
  name?: string;
  parentId?: string;
  index?: number;
  properties?: Record<string, unknown>;
}

interface CommitPlan {
  label: string;
  apply(): void;
  revert(): void;
  /** Called after the command ran or was reverted (not during history replay). */
  after?(): void;
}

export class ProjectController {
  private readonly deps: ProjectControllerDeps;
  /** Run id of the agent task currently executing (set by `withTask`). */
  private currentRunId: string | null = null;
  /** Optional provider of registered tool names for `get_app_capabilities`. */
  private toolNamesProvider: (() => string[]) | null = null;

  /** Wired by the agent store so capability discovery reports real tools. */
  public setToolNamesProvider(provider: (() => string[]) | null): void {
    this.toolNamesProvider = provider;
  }

  public constructor(deps: ProjectControllerDeps = defaultDeps) {
    this.deps = deps;
  }

  // ---------------------------------------------------------------- task scope

  /**
   * Opens a history transaction for one AI task (one user request / one agent
   * run id). Every mutation committed while the task is open - and only those
   * - is grouped into one composite history entry.
   */
  public beginTask(runId: string, label = "AI task"): void {
    this.history().beginTransaction(runId, label);
  }

  /** Closes the task transaction and records it as one Undo step. */
  public endTask(runId: string): void {
    this.history().commitTransaction(runId);
  }

  /** Current transaction id, or null when no task is open. */
  public activeTaskId(): string | null {
    return this.history().currentTransactionId();
  }

  /**
   * Runs a tool handler body under a run id. If an agent task transaction is
   * not open yet it is opened here, so even a bare ToolRegistry call groups
   * its mutations under the run id it was given.
   */
  public withTask<T>(runId: string | undefined, fn: () => T): T {
    if (!runId) return fn();
    const history = this.history();
    // If an agent task transaction is already open (AgentService.beginTask),
    // the tool joins it. Otherwise this call opens its own scoped transaction
    // and closes it as soon as the handler returns, so a bare tool invocation
    // is still exactly one Undo step.
    const openedHere = !history.transactionActive();
    if (openedHere) history.beginTransaction(runId, "AI task");
    const previous = this.currentRunId;
    this.currentRunId = runId;
    const finish = (): void => {
      this.currentRunId = previous;
      if (openedHere) history.commitTransaction(runId);
    };
    let result: T;
    try {
      result = fn();
    } catch (error) {
      finish();
      throw error;
    }
    const maybePromise = result as unknown as { then?: (onFulfilled: () => void, onRejected: () => void) => unknown } | null;
    if (maybePromise && typeof maybePromise.then === "function") {
      return Promise.resolve(result).finally(finish) as unknown as T;
    }
    finish();
    return result;
  }

  /** Id of the run currently executing, when inside `withTask`. */
  public getCurrentRunId(): string | null {
    return this.currentRunId;
  }

  // ---------------------------------------------------------------- services

  private project(): ProjectService {
    return Container.resolve<ProjectService>(ProjectService.NAME);
  }

  private history(): HistoryService {
    return Container.resolve<HistoryService>(HistoryService.NAME);
  }

  private selection(): SelectionService {
    return Container.resolve<SelectionService>(SelectionService.NAME);
  }

  private requireProject(): ProjectService {
    const project = this.project();
    if (!project.hasProject()) throw new Error("No project is loaded. Create or open a project first.");
    return project;
  }

  private requireNode(id: string): ElementNode {
    const node = this.requireProject().getRoot().findById(id);
    if (!node) throw new Error(`No element with id "${id}".`);
    return node;
  }

  private hasService(name: string): boolean {
    return ServiceRegistry.get().has(name);
  }

  private requireType(typeId: string): ElementType {
    const type = ElementRegistry.get().get(typeId);
    if (!type) {
      const known = ElementRegistry.get()
        .list()
        .map(t => t.metadata().id)
        .join(", ");
      throw new Error(`Unknown element type "${typeId}". Available types: ${known}`);
    }
    return type;
  }

  /**
   * Runs a mutation as one history command and refreshes the store. When an
   * agent task is open the command is recorded into its transaction instead
   * of the top-level history, so the whole task is one Undo step.
   */
  private commit(plan: CommitPlan): void {
    const history = this.history();
    const runId = this.currentRunId ?? history.currentTransactionId();
    if (runId && !history.transactionActive()) {
      history.beginTransaction(runId, "AI task");
    }
    history.execute({
      label: plan.label,
      apply: plan.apply,
      revert: plan.revert
    });
    plan.after?.();
    this.deps.notify();
  }

  // ---------------------------------------------------------------- project

  public getProjectState(): unknown {
    const project = this.project();
    if (!project.hasProject()) {
      return {
        hasProject: false,
        templates: TemplateRegistry.ids(),
        hint: "No project is open. Use create_project (pick a template with list_project_templates), open_recent_project, or an import tool."
      };
    }
    const meta = project.getMeta();
    const root = project.getRoot();
    const selection = this.selection();
    const history = this.history();
    return {
      meta: {
        id: meta.id,
        name: meta.name,
        namespace: meta.namespace,
        createdAt: new Date(meta.createdAt).toISOString(),
        updatedAt: new Date(meta.updatedAt).toISOString()
      },
      dirty: project.isDirty(),
      root: { id: root.id, typeId: root.typeId, name: root.name, size: root.properties["size"] ?? null },
      elementCount: this.countNodes(root),
      maxDepth: this.depth(root),
      selection: selection.ids(),
      primarySelection: selection.primary(),
      canUndo: history.canUndo(),
      canRedo: history.canRedo(),
      historyDepth: history.history().length
    };
  }

  public getProjectTree(maxDepth = 12): unknown {
    const root = this.requireProject().getRoot();
    const build = (node: ElementNode, depth: number): Record<string, unknown> => {
      const out: Record<string, unknown> = {
        id: node.id,
        typeId: node.typeId,
        name: node.name
      };
      if (node.locked) out["locked"] = true;
      if (depth < maxDepth && node.children.length > 0) {
        out["children"] = node.children.map(child => build(child, depth + 1));
      } else if (node.children.length > 0) {
        out["childCount"] = node.children.length;
        out["truncated"] = true;
      }
      return out;
    };
    const tree = build(root, 0);
    return { maxDepth, tree };
  }

  public createProject(name: string, namespace: string, template: TemplateId | string = "blank"): unknown {
    const cleanName = name.trim();
    if (!cleanName) throw new Error("Project name cannot be empty.");
    const cleanNs = namespace.trim() || "custom_namespace";
    const project = this.project();
    if (project.hasProject()) {
      throw new Error("A project is already open. Close it first before creating another one.");
    }
    const info = TemplateRegistry.require(String(template));
    const { root } = ProjectTemplates.build(info.id);
    const meta = {
      id: nanoid(12),
      name: cleanName,
      namespace: cleanNs,
      rootId: root.id,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    project.set(meta, root);
    // A newly created project replaces the previous document, so earlier
    // history no longer applies - but an in-flight agent task stays open.
    this.history().clear({ keepTransaction: true });
    this.selection().clear();
    this.deps.notify();
    return {
      created: true,
      id: meta.id,
      name: meta.name,
      namespace: meta.namespace,
      template: info.id,
      templateTitle: info.title,
      screenTarget: info.screenTarget ?? null,
      rootId: root.id,
      elementCount: this.countNodes(root)
    };
  }

  public renameProject(name: string): unknown {
    const clean = name.trim();
    if (!clean) throw new Error("Project name cannot be empty.");
    const project = this.requireProject();
    const prev = project.getMeta().name;
    this.commit({
      label: "Rename Project",
      apply: () => {
        this.project().renameProject(clean);
      },
      revert: () => {
        this.project().renameProject(prev);
      }
    });
    return { name: clean, previousName: prev };
  }

  public setProjectNamespace(namespace: string): unknown {
    const clean = namespace.trim();
    if (!clean) throw new Error("Namespace cannot be empty.");
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(clean)) {
      throw new Error(`Invalid namespace "${clean}". Use letters, digits and underscores, starting with a letter or underscore.`);
    }
    const project = this.requireProject();
    const prev = project.getMeta().namespace;
    this.commit({
      label: "Set Namespace",
      apply: () => {
        this.project().setNamespace(clean);
      },
      revert: () => {
        this.project().setNamespace(prev);
      }
    });
    return { namespace: clean, previousNamespace: prev };
  }

  // ---------------------------------------------------------------- schema

  public getElementTypes(): unknown {
    return ElementRegistry.get()
      .list()
      .map(type => {
        const meta = type.metadata();
        return {
          id: meta.id,
          label: meta.label,
          category: meta.category,
          jsonUiType: meta.jsonUiType,
          acceptsChildren: meta.acceptsChildren
        };
      });
  }

  public getElementSchema(typeId: string): unknown {
    const type = this.requireType(typeId);
    return {
      id: typeId,
      metadata: type.metadata(),
      properties: this.describeSchema(type.schema())
    };
  }

  private describeSchema(schema: PropertySchema): Array<Record<string, unknown>> {
    return schema.list().map(descriptor => {
      const out: Record<string, unknown> = {
        key: descriptor.key,
        label: descriptor.label,
        kind: descriptor.kind,
        group: descriptor.group,
        default: descriptor.default
      };
      if (descriptor.options) out["options"] = descriptor.options;
      if (descriptor.min !== undefined) out["min"] = descriptor.min;
      if (descriptor.max !== undefined) out["max"] = descriptor.max;
      if (descriptor.description) out["description"] = descriptor.description;
      return out;
    });
  }

  public getElementDetails(elementId: string): unknown {
    const node = this.requireNode(elementId);
    const type = ElementRegistry.get().get(node.typeId);
    const bindings = this.hasService(BindingService.NAME)
      ? Container.resolve<BindingService>(BindingService.NAME).get(node.id)
      : [];
    return {
      id: node.id,
      typeId: node.typeId,
      name: node.name,
      parentId: node.parent?.id ?? null,
      path: node.path().map(p => p.name).join(" / "),
      depth: node.path().length - 1,
      locked: node.locked,
      acceptsChildren: type?.metadata().acceptsChildren ?? false,
      properties: node.properties,
      children: node.children.map(child => ({ id: child.id, typeId: child.typeId, name: child.name })),
      childCount: node.children.length,
      bindings
    };
  }

  public getElementProperties(elementId: string): unknown {
    const node = this.requireNode(elementId);
    const schema = this.schemaFor(node.typeId);
    return {
      id: node.id,
      typeId: node.typeId,
      properties: node.properties,
      schema: this.describeSchema(schema)
    };
  }

  // ---------------------------------------------------------------- create / delete / rename / move

  public addElement(spec: CreateElementSpec): unknown {
    const project = this.requireProject();
    const root = project.getRoot();
    const type = this.requireType(spec.typeId);
    const meta = type.metadata();

    const parentId = spec.parentId ?? root.id;
    const parent = root.findById(parentId);
    if (!parent) throw new Error(`Parent element "${parentId}" does not exist.`);
    const parentType = ElementRegistry.get().get(parent.typeId);
    if (parentType && !parentType.metadata().acceptsChildren) {
      throw new Error(`Element type "${parent.typeId}" cannot contain children; pick a panel or stack_panel as parent.`);
    }

    const name = this.uniqueSiblingName(parent, this.cleanName(spec.name, meta.defaultName));
    const props = type.schema().defaults();
    const incoming = this.validateProperties(type, spec.properties ?? {});
    const node = new ElementNode(spec.typeId, name, { ...props, ...incoming });

    const index = spec.index;
    const resolvedIndex =
      typeof index === "number"
        ? Math.max(0, Math.min(Math.floor(index), parent.children.length))
        : parent.children.length;

    this.commit({
      label: `Add ${meta.label}`,
      apply: () => {
        parent.addChild(node, resolvedIndex);
        this.project().markDirty();
      },
      revert: () => {
        parent.removeChild(node);
        this.project().markDirty();
      },
      after: () => this.selection().select(node.id)
    });

    return {
      id: node.id,
      name: node.name,
      typeId: node.typeId,
      parentId: parent.id,
      index: resolvedIndex,
      properties: node.properties
    };
  }

  public deleteElement(elementIds: string[]): unknown {
    const root = this.requireProject().getRoot();
    if (elementIds.length === 0) throw new Error("No element ids given.");
    if (elementIds.includes(root.id)) throw new Error("The project root cannot be deleted.");

    const entries = elementIds.map(id => {
      const node = root.findById(id);
      if (!node) throw new Error(`No element with id "${id}".`);
      if (!node.parent) throw new Error(`Element "${id}" has no parent and cannot be deleted.`);
      return node;
    });

    // Drop nodes whose ancestor is being deleted; the ancestor takes them along.
    const doomed = entries.filter(node => {
      let ancestor = node.parent;
      while (ancestor) {
        if (entries.includes(ancestor)) return false;
        ancestor = ancestor.parent;
      }
      return true;
    });

    const removals = doomed.map(node => ({
      node,
      parent: node.parent!,
      index: node.parent!.children.indexOf(node)
    }));

    this.commit({
      label: doomed.length === 1 ? "Delete Element" : `Delete ${doomed.length} Elements`,
      apply: () => {
        for (const removal of removals) removal.parent.removeChild(removal.node);
        this.project().markDirty();
      },
      revert: () => {
        for (const removal of removals) removal.parent.addChild(removal.node, removal.index);
        this.project().markDirty();
      }
    });

    return { deleted: doomed.map(node => ({ id: node.id, name: node.name })) };
  }

  public duplicateElement(elementId: string, newParentId?: string, newName?: string): unknown {
    const project = this.requireProject();
    const root = project.getRoot();
    const node = root.findById(elementId);
    if (!node) throw new Error(`No element with id "${elementId}".`);
    if (!node.parent) throw new Error("The project root cannot be duplicated.");

    const parent = newParentId ? root.findById(newParentId) : node.parent;
    if (!parent) throw new Error(`Parent element "${newParentId}" does not exist.`);
    const parentType = ElementRegistry.get().get(parent.typeId);
    if (parentType && !parentType.metadata().acceptsChildren) {
      throw new Error(`Element type "${parent.typeId}" cannot contain children.`);
    }

    const copy = node.clone();
    const baseName = newName ? this.cleanName(newName, node.name + "_copy") : node.name + "_copy";
    copy.name = this.uniqueSiblingName(parent, baseName);
    const index = parent.children.length;

    this.commit({
      label: "Duplicate Element",
      apply: () => {
        parent.addChild(copy, index);
        this.project().markDirty();
      },
      revert: () => {
        parent.removeChild(copy);
        this.project().markDirty();
      },
      after: () => this.selection().select(copy.id)
    });

    return { id: copy.id, name: copy.name, sourceId: node.id, parentId: parent.id, index };
  }

  public renameElement(elementId: string, newName: string): unknown {
    const node = this.requireNode(elementId);
    const clean = this.cleanName(newName, node.name);
    if (node.parent) {
      const clash = node.parent.children.find(child => child !== node && child.name === clean);
      if (clash) throw new Error(`A sibling element named "${clean}" already exists (id ${clash.id}).`);
    }
    const prev = node.name;
    this.commit({
      label: "Rename Element",
      apply: () => {
        node.name = clean;
        this.project().markDirty();
      },
      revert: () => {
        node.name = prev;
        this.project().markDirty();
      }
    });
    return { id: node.id, name: clean, previousName: prev };
  }

  public moveElement(elementId: string, newParentId: string, index?: number): unknown {
    const root = this.requireProject().getRoot();
    const node = root.findById(elementId);
    if (!node) throw new Error(`No element with id "${elementId}".`);
    if (!node.parent) throw new Error("The project root cannot be moved.");
    const newParent = root.findById(newParentId);
    if (!newParent) throw new Error(`Parent element "${newParentId}" does not exist.`);
    if (newParent === node) throw new Error("An element cannot be its own parent.");
    if (newParent.path().includes(node)) {
      throw new Error("An element cannot be moved into one of its own descendants.");
    }
    const parentType = ElementRegistry.get().get(newParent.typeId);
    if (parentType && !parentType.metadata().acceptsChildren) {
      throw new Error(`Element type "${newParent.typeId}" cannot contain children.`);
    }

    const prevParent = node.parent;
    const prevIndex = prevParent.children.indexOf(node);
    let targetIndex = typeof index === "number" ? Math.floor(index) : newParent.children.length;
    if (newParent === prevParent && targetIndex > prevIndex) targetIndex -= 1;
    targetIndex = Math.max(0, Math.min(targetIndex, newParent === prevParent ? newParent.children.length - 1 : newParent.children.length));
    if (newParent === prevParent && targetIndex === prevIndex) {
      return { id: node.id, parentId: newParent.id, index: prevIndex, unchanged: true };
    }

    this.commit({
      label: newParent === prevParent ? "Reorder Element" : "Reparent Element",
      apply: () => {
        prevParent.removeChild(node);
        newParent.addChild(node, targetIndex);
        this.project().markDirty();
      },
      revert: () => {
        newParent.removeChild(node);
        prevParent.addChild(node, prevIndex);
        this.project().markDirty();
      }
    });

    return { id: node.id, parentId: newParent.id, index: targetIndex };
  }

  public reorderElements(parentId: string, childIds: string[]): unknown {
    const parent = this.requireNode(parentId);
    const current = [...parent.children];
    const currentIds = current.map(child => child.id);
    if (childIds.length !== currentIds.length) {
      throw new Error(
        `reorder_elements expects every child id exactly once. Parent "${parent.name}" has ${currentIds.length} child(ren): ${currentIds.join(", ")}`
      );
    }
    const set = new Set(childIds);
    if (set.size !== currentIds.length || currentIds.some(id => !set.has(id))) {
      throw new Error("reorder_elements expects every child id exactly once.");
    }
    const previous = current.map(child => child.id);
    const nextNodes = childIds.map(id => current.find(child => child.id === id)!);
    const nextIds = [...childIds];

    this.commit({
      label: "Reorder Elements",
      apply: () => {
        parent.children.splice(0, parent.children.length, ...nextNodes);
        this.project().markDirty();
      },
      revert: () => {
        const back = previous.map(id => nextNodes.find(node => node.id === id)!);
        parent.children.splice(0, parent.children.length, ...back);
        this.project().markDirty();
      }
    });

    return { parentId, order: nextIds };
  }

  // ---------------------------------------------------------------- properties

  public updateElementProperties(elementId: string, properties: Record<string, unknown>): unknown {
    const node = this.requireNode(elementId);
    const type = ElementRegistry.get().get(node.typeId);
    if (!type) throw new Error(`Element type "${node.typeId}" for element "${node.name}" is not registered.`);
    const clean = this.validateProperties(type, properties);
    const keys = Object.keys(clean);
    if (keys.length === 0) throw new Error("No properties to set.");

    const prevValues: Record<string, PropertyValue> = {};
    for (const key of keys) prevValues[key] = node.properties[key];

    this.commit({
      label: `Set ${keys.join(", ")}`,
      apply: () => {
        const target = this.requireNode(elementId);
        for (const key of keys) target.properties[key] = clean[key];
        this.project().markDirty();
      },
      revert: () => {
        const target = this.requireNode(elementId);
        for (const key of keys) {
          if (prevValues[key] === undefined) delete target.properties[key];
          else target.properties[key] = prevValues[key];
        }
        this.project().markDirty();
      }
    });

    return { id: elementId, updated: keys, properties: this.requireNode(elementId).properties };
  }

  public updateMultipleElements(
    updates: Array<{ elementId: string; properties: Record<string, unknown> }>
  ): unknown {
    if (updates.length === 0) throw new Error("No updates given.");
    const plan: Array<{
      node: ElementNode;
      next: Record<string, PropertyValue>;
      prev: Record<string, PropertyValue | undefined>;
    }> = [];

    for (const update of updates) {
      const node = this.requireNode(update.elementId);
      const type = ElementRegistry.get().get(node.typeId);
      if (!type) throw new Error(`Element type "${node.typeId}" for element "${node.name}" is not registered.`);
      const next = this.validateProperties(type, update.properties);
      const prev: Record<string, PropertyValue | undefined> = {};
      for (const key of Object.keys(next)) prev[key] = node.properties[key];
      plan.push({ node, next, prev });
    }

    this.commit({
      label: `Update ${plan.length} Elements`,
      apply: () => {
        for (const entry of plan) {
          for (const [key, value] of Object.entries(entry.next)) entry.node.properties[key] = value;
        }
        this.project().markDirty();
      },
      revert: () => {
        for (const entry of plan) {
          for (const [key] of Object.entries(entry.next)) {
            const before = entry.prev[key];
            if (before === undefined) delete entry.node.properties[key];
            else entry.node.properties[key] = before;
          }
        }
        this.project().markDirty();
      }
    });

    return {
      updated: plan.map(entry => ({ id: entry.node.id, name: entry.node.name, keys: Object.keys(entry.next) }))
    };
  }

  public setElementAnchor(elementId: string, anchorFrom: string, anchorTo?: string): unknown {
    const to = anchorTo ?? anchorFrom;
    if (!isAnchorName(anchorFrom)) throw new Error(`Invalid anchor_from "${anchorFrom}". Valid anchors: ${this.anchorList()}`);
    if (!isAnchorName(to)) throw new Error(`Invalid anchor_to "${to}". Valid anchors: ${this.anchorList()}`);
    return this.updateElementProperties(elementId, { anchor_from: anchorFrom, anchor_to: to });
  }

  private anchorList(): string {
    return "top_left, top_middle, top_right, left_middle, center, right_middle, bottom_left, bottom_middle, bottom_right";
  }

  public setElementSize(elementId: string, size: [number, number]): unknown {
    const [width, height] = size;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) {
      throw new Error("Size must be two non-negative numbers: [width, height].");
    }
    return this.updateElementProperties(elementId, { size: [width, height] });
  }

  public setElementOffset(elementId: string, offset: [number, number]): unknown {
    const [x, y] = offset;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("Offset must be two numbers: [x, y].");
    }
    return this.updateElementProperties(elementId, { offset: [x, y] });
  }

  /** Validates and normalises property values against the element schema. */
  private validateProperties(type: ElementType, input: Record<string, unknown>): Record<string, PropertyValue> {
    const schema = type.schema();
    const keys = Object.keys(input);
    const unknown = keys.filter(key => !schema.get(key));
    if (unknown.length > 0) {
      const known = schema
        .list()
        .map(p => p.key)
        .join(", ");
      throw new Error(
        `Invalid propert${unknown.length === 1 ? "y" : "ies"} for "${type.metadata().id}": ${unknown.join(", ")}. Valid properties: ${known}`
      );
    }
    const out: Record<string, PropertyValue> = {};
    for (const key of keys) {
      const descriptor = schema.get(key)!;
      out[key] = this.normalizePropertyValue(descriptor, input[key], type.metadata().id);
    }
    return out;
  }

  private normalizePropertyValue(descriptor: PropertyDescriptor, value: unknown, typeId: string): PropertyValue {
    const fail = (expected: string): never => {
      throw new Error(
        `Invalid value for "${descriptor.key}" (${descriptor.kind}${descriptor.options ? `: one of ${descriptor.options.join(", ")}` : ""}) on "${typeId}": expected ${expected}, got ${JSON.stringify(value)}.`
      );
    };

    switch (descriptor.kind) {
      case "string": {
        if (typeof value !== "string") return fail("a string");
        return value;
      }
      case "number": {
        if (typeof value !== "number" || !Number.isFinite(value)) return fail("a number");
        if (descriptor.min !== undefined && value < descriptor.min) return fail(`>= ${descriptor.min}`);
        if (descriptor.max !== undefined && value > descriptor.max) return fail(`<= ${descriptor.max}`);
        return value;
      }
      case "boolean": {
        if (typeof value !== "boolean") return fail("true or false");
        return value;
      }
      case "color": {
        if (typeof value !== "string" || !isHexColor(value)) return fail("a hex color like #ffffff");
        return value;
      }
      case "vec2": {
        if (!Array.isArray(value) || value.length !== 2 || value.some(v => typeof v !== "number" || !Number.isFinite(v))) {
          return fail("[number, number]");
        }
        return [value[0] as number, value[1] as number];
      }
      case "vec4": {
        if (!Array.isArray(value) || value.length !== 4 || value.some(v => typeof v !== "number" || !Number.isFinite(v))) {
          return fail("[number, number, number, number]");
        }
        return [value[0] as number, value[1] as number, value[2] as number, value[3] as number];
      }
      case "enum": {
        if (typeof value !== "string") return fail("a string");
        if (descriptor.options && !descriptor.options.includes(value)) return fail("one of the listed options");
        return value;
      }
      case "anchor": {
        if (!isAnchorName(value)) return fail("an anchor name");
        return value;
      }
      case "texture": {
        if (typeof value !== "string") return fail("a texture name string");
        if (value.length > 0) {
          const known = this.hasService(TextureService.NAME)
            ? Container.resolve<TextureService>(TextureService.NAME).list()
            : [];
          if (known.length > 0 && !known.some(t => t.name === value || t.id === value)) {
            const suggestions = known
              .slice(0, 8)
              .map(t => t.name)
              .join(", ");
            throw new Error(
              `Unknown texture "${value}". Use get_available_textures to list textures (e.g. ${suggestions}).`
            );
          }
        }
        return value;
      }
      case "stringArray": {
        if (!Array.isArray(value) || value.some(v => typeof v !== "string")) return fail("an array of strings");
        return [...(value as string[])];
      }
      case "binding": {
        if (
          !value ||
          typeof value !== "object" ||
          typeof (value as { binding_name?: unknown }).binding_name !== "string"
        ) {
          return fail("a binding object with binding_name");
        }
        return value as PropertyValue;
      }
      default:
        return fail(descriptor.kind);
    }
  }

  // ---------------------------------------------------------------- editor ops

  public getSelectedElements(): unknown {
    const selection = this.selection();
    const root = this.requireProject().getRoot();
    const ids = selection.ids();
    return {
      primary: selection.primary(),
      selection: ids.map(id => {
        const node = root.findById(id);
        return node ? { id, name: node.name, typeId: node.typeId } : null;
      }).filter(Boolean)
    };
  }

  public selectElements(elementIds: string[]): unknown {
    const project = this.requireProject();
    const root = project.getRoot();
    const selection = this.selection();
    if (elementIds.length === 0) {
      selection.clear();
      this.deps.notify();
      return { selection: [], primary: null };
    }
    const missing = elementIds.filter(id => !root.findById(id));
    if (missing.length > 0) throw new Error(`No element(s) with id: ${missing.join(", ")}`);
    if (elementIds.length === 1) selection.select(elementIds[0]);
    else selection.selectMany(elementIds);
    this.deps.notify();
    return { selection: selection.ids(), primary: selection.primary() };
  }

  public undo(): unknown {
    const history = this.history();
    if (!history.canUndo()) throw new Error("Nothing to undo.");
    history.undo();
    this.deps.notify();
    return { undone: true, canUndo: history.canUndo(), canRedo: history.canRedo() };
  }

  public redo(): unknown {
    const history = this.history();
    if (!history.canRedo()) throw new Error("Nothing to redo.");
    history.redo();
    this.deps.notify();
    return { redone: true, canUndo: history.canUndo(), canRedo: history.canRedo() };
  }

  public getAvailableTextures(): unknown {
    const textures = this.hasService(TextureService.NAME)
      ? Container.resolve<TextureService>(TextureService.NAME).list()
      : [];
    return textures.map(t => ({
      name: t.name,
      id: t.id,
      source: t.source,
      size: [t.width, t.height],
      nineSlice: t.nineSlice
    }));
  }

  public getAvailableBindings(): unknown {
    const service = this.hasService(BindingService.NAME)
      ? Container.resolve<BindingService>(BindingService.NAME)
      : null;
    if (!service) return { bindings: [], types: ["global", "view", "collection", "collection_details", "none"] };
    const root = this.requireProject().getRoot();
    const out: Array<{ elementId: string; elementName: string; bindings: BindingDescriptor[] }> = [];
    for (const [elementId, bindings] of service.all()) {
      const node = root.findById(elementId);
      out.push({ elementId, elementName: node?.name ?? "(deleted)", bindings });
    }
    return { bindings: out, types: ["global", "view", "collection", "collection_details", "none"] };
  }

  // ---------------------------------------------------------------- export

  public exportJsonUi(): unknown {
    const project = this.requireProject();
    const exporter = new JsonUiExporter();
    const result = exporter.export(project.getMeta().namespace, project.getRoot());
    return { namespace: project.getMeta().namespace, json: result.json, text: result.text };
  }

  public async exportJfProject(): Promise<unknown> {
    const project = this.requireProject();
    const text = await JfProjectFormat.export();
    return { filename: `${project.getMeta().name}.${JfProjectFormat.EXTENSION}`, text, bytes: text.length };
  }

  public async buildAddon(settings?: Partial<AddonExportSettings>): Promise<unknown> {
    const service = Container.resolve<AddonExportService>(AddonExportService.NAME);
    const merged: AddonExportSettings = { ...service.defaults(), ...(settings ?? {}) };
    const result = await service.build(merged);
    const bytes = new Uint8Array(await result.blob.arrayBuffer());
    let base64 = "";
    // Browsers/Node both have btoa; fall back to hex if not (should not happen).
    if (typeof btoa === "function") {
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      base64 = btoa(binary);
    }
    return {
      filename: result.filename,
      files: result.files,
      warnings: result.warnings,
      bytes: bytes.length,
      base64
    };
  }

  public getProjectSnapshotText(): string {
    const project = this.requireProject();
    const snapshot: ProjectSnapshot = project.snapshot();
    return ProjectSerializer.toJson(snapshot);
  }


  // ---------------------------------------------------------- capabilities

  /**
   * Runtime capability discovery for the agent: whatever the installed app
   * actually offers right now (element types from the registry, templates
   * from the shared registry, presets/textures/bindings from their services,
   * registered tool names when wired). Sections can be requested
   * individually to keep payloads small.
   */
  public getAppCapabilities(section = "all"): unknown {
    const wanted = (name: string) => section === "all" || section === name;
    const out: Record<string, unknown> = {
      application: {
        name: "JsonForge",
        version: APP_VERSION,
        description: "Visual editor for Minecraft Bedrock JSON UI with an autonomous AI agent."
      }
    };
    if (wanted("tools")) {
      out["tools"] = this.toolNamesProvider ? this.toolNamesProvider() : [];
    }
    if (wanted("elements")) {
      out["elementTypes"] = this.getElementTypes();
    }
    if (wanted("templates")) {
      out["templates"] = TemplateRegistry.summaries();
    }
    if (wanted("presets")) {
      out["presets"] = this.listPresets();
    }
    if (wanted("textures")) {
      const textures = this.getAvailableTextures() as Array<Record<string, unknown>>;
      out["textures"] = {
        count: textures.length,
        names: textures.slice(0, 100).map(t => t["name"]),
        truncated: textures.length > 100
      };
    }
    if (wanted("bindings")) {
      out["bindings"] = {
        types: ["global", "view", "collection", "collection_details", "none"],
        hint: "Use get_element_bindings / set_element_bindings on an element."
      };
    }
    if (wanted("exports")) {
      out["exports"] = [
        { format: "json-ui", tool: "export_project_to_file", description: "Minecraft Bedrock JSON UI (.json)" },
        { format: "jfproject", tool: "export_project_to_file", description: "JsonForge bundle (.jfproject)" },
        { format: "mcaddon", tool: "export_project_to_file", description: "Addon archive (.mcaddon) via build_addon" },
        { format: "mcpack", tool: "export_project_to_file", description: "Single pack (.mcpack) via build_addon" }
      ];
      out["imports"] = [
        { format: "json-ui", tool: "import_json_ui", description: "JSON UI file picked by the user" },
        { format: "jfproject", tool: "import_jfproject", description: ".jfproject bundle picked by the user" }
      ];
    }
    const project = this.project();
    out["project"] = {
      open: project.hasProject(),
      name: project.hasProject() ? project.getMeta().name : null,
      dirty: project.hasProject() ? project.isDirty() : false
    };
    return out;
  }

  public listProjectTemplates(): unknown {
    return { templates: TemplateRegistry.summaries() };
  }

  // ------------------------------------------------------- project lifecycle

  public async listRecentProjects(limit = 20): Promise<unknown> {
    if (!this.hasService(PersistenceService.NAME)) return { projects: [] };
    const persistence = Container.resolve<PersistenceService>(PersistenceService.NAME);
    const rows = await persistence.listProjects();
    const projects = rows
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map(row => ({ id: row.id, name: row.name, updatedAt: new Date(row.updatedAt).toISOString() }));
    return { projects };
  }

  public async openRecentProject(projectId: string): Promise<unknown> {
    if (!this.hasService(PersistenceService.NAME)) {
      throw new Error("Project storage is unavailable in this environment.");
    }
    const persistence = Container.resolve<PersistenceService>(PersistenceService.NAME);
    const row = await persistence.getProject(projectId);
    if (!row) throw new Error(`No saved project with id "${projectId}". Use list_recent_projects to see what exists.`);
    const snapshot = row.data as ProjectSnapshot;
    this.project().load(snapshot);
    this.history().clear({ keepTransaction: true });
    this.selection().clear();
    this.deps.notify();
    const meta = this.project().getMeta();
    return { opened: true, id: meta.id, name: meta.name, namespace: meta.namespace, elementCount: this.countNodes(this.project().getRoot()) };
  }

  public async saveProject(): Promise<unknown> {
    const project = this.requireProject();
    if (!this.hasService(PersistenceService.NAME)) {
      throw new Error("Project storage is unavailable in this environment.");
    }
    const snapshot = project.snapshot();
    const persistence = Container.resolve<PersistenceService>(PersistenceService.NAME);
    await persistence.putProject(snapshot.meta.id, snapshot.meta.name, snapshot);
    project.markClean();
    return { saved: true, id: snapshot.meta.id, name: snapshot.meta.name, updatedAt: new Date(snapshot.meta.updatedAt).toISOString() };
  }

  public closeProject(): unknown {
    const project = this.project();
    if (!project.hasProject()) return { closed: false, reason: "No project is open." };
    const name = project.getMeta().name;
    project.close();
    this.history().clear({ keepTransaction: true });
    this.selection().clear();
    this.deps.notify();
    return { closed: true, name };
  }

  // ---------------------------------------------------------------- presets

  public listPresets(): unknown {
    if (!this.hasService(PresetService.NAME)) return { presets: [] };
    const service = Container.resolve<PresetService>(PresetService.NAME);
    return {
      presets: service.list().map(preset => ({
        id: preset.id,
        label: preset.label,
        description: preset.description ?? null
      }))
    };
  }

  public applyPreset(presetId: string, parentId?: string): unknown {
    if (!this.hasService(PresetService.NAME)) throw new Error("The preset library is unavailable in this environment.");
    const service = Container.resolve<PresetService>(PresetService.NAME);
    const preset = service.get(presetId);
    if (!preset) {
      const available = service.list().map(p => p.id).join(", ");
      throw new Error(`Unknown preset "${presetId}". Available presets: ${available}.`);
    }
    const project = this.requireProject();
    const root = project.getRoot();
    const parent = parentId ? this.requireNode(parentId) : root;
    const node = preset.factory();
    node.name = this.uniqueSiblingName(parent, node.name);
    const index = parent.children.length;
    this.commit({
      label: `Apply Preset ${preset.label}`,
      apply: () => {
        parent.addChild(node, index);
        project.markDirty();
      },
      revert: () => {
        parent.removeChild(node);
        project.markDirty();
      }
    });
    return { applied: true, presetId, presetLabel: preset.label, id: node.id, name: node.name, typeId: node.typeId, elementCount: this.countNodes(node) };
  }

  // ---------------------------------------------------------------- bindings

  private bindingsService(): BindingService | null {
    return this.hasService(BindingService.NAME)
      ? Container.resolve<BindingService>(BindingService.NAME)
      : null;
  }

  private validateBindings(input: unknown): BindingDescriptor[] {
    if (!Array.isArray(input)) throw new Error("bindings must be an array.");
    const types = ["global", "view", "collection", "collection_details", "none"];
    return input.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new Error(`bindings[${index}] must be an object.`);
      const b = raw as Record<string, unknown>;
      const name = typeof b["binding_name"] === "string" ? (b["binding_name"] as string).trim() : "";
      if (!name) throw new Error(`bindings[${index}] requires a non-empty binding_name.`);
      const type = b["binding_type"];
      if (type !== undefined && !types.includes(String(type))) {
        throw new Error(`bindings[${index}].binding_type must be one of: ${types.join(", ")}.`);
      }
      const str = (key: string): string | undefined =>
        typeof b[key] === "string" && (b[key] as string).length > 0 ? (b[key] as string) : undefined;
      return {
        id: typeof b["id"] === "string" ? (b["id"] as string) : nanoid(8),
        binding_name: name,
        binding_type: type as BindingDescriptor["binding_type"],
        source_property_name: str("source_property_name"),
        target_property_name: str("target_property_name"),
        source_control_name: str("source_control_name"),
        binding_collection_name: str("binding_collection_name")
      };
    });
  }

  public getElementBindings(elementId: string): unknown {
    this.requireNode(elementId);
    const service = this.bindingsService();
    return { elementId, bindings: service ? service.get(elementId) : [], types: ["global", "view", "collection", "collection_details", "none"] };
  }

  public setElementBindings(elementId: string, bindings: unknown): unknown {
    const node = this.requireNode(elementId);
    const service = this.bindingsService();
    if (!service) throw new Error("The binding service is unavailable in this environment.");
    const next = this.validateBindings(bindings);
    const prev = service.get(elementId).map(b => ({ ...b }));
    this.commit({
      label: `Bindings of ${node.name}`,
      apply: () => service.set(elementId, next),
      revert: () => service.set(elementId, prev)
    });
    return { elementId, bindings: next };
  }

  public clearElementBindings(elementId: string): unknown {
    const node = this.requireNode(elementId);
    const service = this.bindingsService();
    if (!service) throw new Error("The binding service is unavailable in this environment.");
    const prev = service.get(elementId).map(b => ({ ...b }));
    this.commit({
      label: `Clear bindings of ${node.name}`,
      apply: () => service.clear(elementId),
      revert: () => service.set(elementId, prev)
    });
    return { elementId, cleared: prev.length };
  }

  // ---------------------------------------------------------------- textures

  private textureService(): TextureService | null {
    return this.hasService(TextureService.NAME)
      ? Container.resolve<TextureService>(TextureService.NAME)
      : null;
  }

  public async importTexture(file: File): Promise<unknown> {
    const service = this.textureService();
    if (!service) throw new Error("The texture service is unavailable in this environment.");
    const meta = await service.upload(file);
    return { imported: true, id: meta.id, name: meta.name, source: meta.source, size: [meta.width, meta.height] };
  }

  /** Lets the user pick an image file with the native/OS file picker and imports it. */
  public async importTextureFromDialog(): Promise<unknown> {
    if (typeof document === "undefined") {
      throw new Error("No file picker is available in this environment.");
    }
    const file = await new Promise<File | null>(resolve => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.tga";
      input.onchange = () => resolve(input.files?.[0] ?? null);
      input.click();
    });
    if (!file) return { imported: false, cancelled: true };
    return this.importTexture(file);
  }

  public async removeTexture(textureRef: string): Promise<unknown> {
    const service = this.textureService();
    if (!service) throw new Error("The texture service is unavailable in this environment.");
    const meta = service.get(textureRef) ?? service.findByName(textureRef);
    if (!meta) throw new Error(`No texture "${textureRef}". Use get_available_textures to list them.`);
    if (meta.source !== "user") {
      throw new Error(`"${meta.name}" is a bundled texture and cannot be removed.`);
    }
    await service.remove(meta.id);
    return { removed: true, id: meta.id, name: meta.name };
  }

  public assignTexture(elementId: string, textureName: string): unknown {
    const service = this.textureService();
    if (service) {
      const known = service.list().some(t => t.name === textureName);
      if (!known) {
        const sample = service.list().slice(0, 8).map(t => t.name).join(", ");
        throw new Error(`Unknown texture "${textureName}". Available textures include: ${sample}.`);
      }
    }
    return this.updateElementProperties(elementId, { texture: textureName });
  }

  // ------------------------------------------------------------------- canvas

  public getCanvasView(): unknown {
    const editor = useEditorStore.getState();
    return {
      zoom: editor.zoom,
      pan: [editor.panX, editor.panY],
      showGrid: editor.showGrid,
      snapToGrid: editor.snapToGrid,
      gridSize: editor.gridSize,
      viewMode: editor.viewMode,
      canvasMode: editor.canvasMode,
      uiScale: editor.uiScale,
      showRulers: editor.showRulers,
      showOutlines: editor.showOutlines,
      selection: this.project().hasProject() ? this.selection().ids() : []
    };
  }

  public setCanvasView(patch: {
    zoom?: number;
    showGrid?: boolean;
    snapToGrid?: boolean;
    gridSize?: number;
    viewMode?: "edit" | "preview";
    canvasMode?: "select" | "pan" | "marquee";
    uiScale?: number;
    showRulers?: boolean;
    showOutlines?: boolean;
  }): unknown {
    const editor = useEditorStore.getState();
    if (typeof patch.zoom === "number") editor.setZoom(patch.zoom);
    if (typeof patch.gridSize === "number") editor.setGridSize(patch.gridSize);
    if (patch.viewMode) editor.setViewMode(patch.viewMode);
    if (patch.canvasMode) editor.setCanvasMode(patch.canvasMode);
    if (typeof patch.uiScale === "number") editor.setUiScale(patch.uiScale);
    if (typeof patch.showGrid === "boolean" && patch.showGrid !== editor.showGrid) editor.toggleGrid();
    if (typeof patch.snapToGrid === "boolean" && patch.snapToGrid !== editor.snapToGrid) editor.toggleSnap();
    if (typeof patch.showRulers === "boolean" && patch.showRulers !== editor.showRulers) editor.toggleRulers();
    if (typeof patch.showOutlines === "boolean" && patch.showOutlines !== editor.showOutlines) editor.toggleOutlines();
    return this.getCanvasView();
  }

  /** Aligns the current selection inside its parents (same math as the canvas toolbar). */
  public alignSelected(mode: string): unknown {
    const valid: AlignMode[] = ["left", "center-h", "right", "top", "center-v", "bottom"];
    if (!valid.includes(mode as AlignMode)) {
      throw new Error(`Invalid align mode "${mode}". Valid modes: ${valid.join(", ")}.`);
    }
    const project = this.requireProject();
    const root = project.getRoot();
    const rootSize = (root.properties["size"] as [number, number]) ?? [384, 216];
    const rootBox = { x: 0, y: 0, width: rootSize[0], height: rootSize[1] };
    const nodes = this.selection()
      .ids()
      .map(id => root.findById(id))
      .filter((n): n is ElementNode => n !== null);
    if (nodes.length === 0) throw new Error("Nothing is selected. Select elements first (select_elements).");
    const entries = alignEntries(nodes, mode as AlignMode, rootBox);
    if (entries.length === 0) return { aligned: 0, mode, note: "Selection is already aligned." };
    this.updateMultipleElements(entries.map(entry => ({ elementId: entry.elementId, properties: { [entry.key]: entry.next } })));
    return { aligned: entries.length, mode };
  }

  // --------------------------------------------------------------- validation

  /**
   * Structural validation of the open project: names, duplicate siblings,
   * unknown element types, missing texture references, orphaned bindings and
   * a real JSON UI render. Returns issues instead of throwing.
   */
  public validateProject(): unknown {
    const project = this.requireProject();
    const root = project.getRoot();
    const issues: Array<{ severity: "error" | "warning"; message: string; elementId?: string }> = [];
    const namePattern = /^[a-zA-Z_][a-zA-Z0-9_.-]*$/;
    const knownTextures = new Set(
      (this.textureService()?.list() ?? []).map(t => t.name)
    );
    let elementCount = 0;
    let leafCount = 0;

    const walk = (node: ElementNode): void => {
      elementCount += 1;
      if (node.children.length === 0) leafCount += 1;
      if (!namePattern.test(node.name)) {
        issues.push({ severity: "error", elementId: node.id, message: `Element name "${node.name}" is not a valid JSON UI name.` });
      }
      if (!ElementRegistry.get().get(node.typeId)) {
        issues.push({ severity: "error", elementId: node.id, message: `Element "${node.name}" has unknown type "${node.typeId}".` });
      }
      const siblingNames = new Map<string, number>();
      for (const child of node.children) siblingNames.set(child.name, (siblingNames.get(child.name) ?? 0) + 1);
      for (const [childName, count] of siblingNames) {
        if (count > 1) {
          issues.push({ severity: "error", elementId: node.id, message: `Duplicate sibling name "${childName}" under "${node.name}".` });
        }
      }
      const texture = node.properties["texture"];
      if (typeof texture === "string" && texture.length > 0 && knownTextures.size > 0 && !knownTextures.has(texture)) {
        issues.push({ severity: "warning", elementId: node.id, message: `Element "${node.name}" references unknown texture "${texture}".` });
      }
      for (const child of node.children) walk(child);
    };
    walk(root);

    const rootSize = root.properties["size"];
    if (!Array.isArray(rootSize) || rootSize.length !== 2) {
      issues.push({ severity: "warning", elementId: root.id, message: "Root element has no size property; the exporter will guess 384x216." });
    }

    const bindingService = this.bindingsService();
    if (bindingService) {
      for (const elementId of bindingService.all().keys()) {
        if (!root.findById(elementId)) {
          issues.push({ severity: "warning", elementId, message: "Bindings exist for an element that is no longer in the project." });
        }
      }
    }

    let renders = true;
    try {
      new JsonUiExporter().export(project.getMeta().namespace, root);
    } catch (error) {
      renders = false;
      issues.push({ severity: "error", message: `JSON UI render failed: ${error instanceof Error ? error.message : String(error)}` });
    }

    return {
      valid: !issues.some(issue => issue.severity === "error"),
      renders,
      elementCount,
      leafCount,
      maxDepth: this.depth(root),
      issues
    };
  }

  // ------------------------------------------------------------ files & worlds

  private fileService(): FileService {
    return Container.resolve<FileService>(FileService.NAME);
  }

  /**
   * Saves an export through the real file picker (native dialog in Electron,
   * download/file picker on the web). Returns cancelled when the user aborts.
   */
  public async exportToFile(request: {
    format: "json-ui" | "jfproject" | "mcaddon" | "mcpack";
    filename?: string;
    settings?: Partial<AddonExportSettings>;
  }): Promise<unknown> {
    const project = this.requireProject();
    const meta = project.getMeta();
    const files = this.fileService();
    const suggested = request.filename?.trim();

    if (request.format === "json-ui") {
      const exported = this.exportJsonUi() as { text: string };
      const handle = await files.saveFile(exported.text, suggested ?? `${meta.name}-ui.json`, [
        { name: "JSON UI", extensions: ["json"] }
      ]);
      return handle
        ? { saved: true, format: request.format, filename: handle.name, path: handle.path ?? null }
        : { saved: false, cancelled: true, format: request.format };
    }
    if (request.format === "jfproject") {
      const exported = (await this.exportJfProject()) as { text: string };
      const handle = await files.saveFile(exported.text, suggested ?? `${meta.name}.jfproject`, [
        { name: "JsonForge Project", extensions: ["jfproject"] }
      ]);
      return handle
        ? { saved: true, format: request.format, filename: handle.name, path: handle.path ?? null }
        : { saved: false, cancelled: true, format: request.format };
    }

    const built = (await this.buildAddon(request.settings ?? {})) as { filename: string; base64: string; bytes: number };
    const binary = base64ToBytes(built.base64);
    const handle = await files.saveBinaryFile(binary, suggested ?? built.filename, [
      { name: request.format === "mcaddon" ? "Minecraft Addon" : "Minecraft Pack", extensions: [request.format] }
    ]);
    return handle
      ? { saved: true, format: request.format, filename: handle.name, path: handle.path ?? null, bytes: built.bytes }
      : { saved: false, cancelled: true, format: request.format };
  }

  /** Replaces the current project with a user-picked JSON UI file. */
  public async importJsonUiFromDialog(): Promise<unknown> {
    const result = await this.fileService().openFile([{ name: "JSON UI", extensions: ["json"] }]);
    if (!result) return { imported: false, cancelled: true };
    const { namespace, root } = new JsonUiImporter().import(result.content);
    const meta = {
      id: nanoid(12),
      name: root.name,
      namespace,
      rootId: root.id,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this.project().set(meta, root);
    this.history().clear({ keepTransaction: true });
    this.selection().clear();
    this.deps.notify();
    return { imported: true, name: meta.name, namespace, elementCount: this.countNodes(root), sourceFile: result.handle.name };
  }

  /** Replaces the current project with a user-picked .jfproject bundle. */
  public async importJfProjectFromDialog(): Promise<unknown> {
    const result = await this.fileService().openFile([
      { name: "JsonForge Project", extensions: ["jfproject"] },
      { name: "JsonForge Outline", extensions: ["jfproj", "json"] }
    ]);
    if (!result) return { imported: false, cancelled: true };
    const looksBundled =
      result.handle.name.endsWith(".jfproject") ||
      result.content.includes('"format":"jfproject"') ||
      result.content.includes('"format": "jfproject"');
    if (looksBundled) {
      await JfProjectFormat.import(result.content);
    } else {
      this.project().load(ProjectSerializer.fromJson(result.content));
    }
    this.history().clear({ keepTransaction: true });
    this.selection().clear();
    this.deps.notify();
    const meta = this.project().getMeta();
    return { imported: true, name: meta.name, namespace: meta.namespace, sourceFile: result.handle.name, elementCount: this.countNodes(this.project().getRoot()) };
  }

  public async listWorlds(): Promise<unknown> {
    if (!this.hasService(WorldInstallService.NAME)) return { worlds: [] };
    const service = Container.resolve<WorldInstallService>(WorldInstallService.NAME);
    const worlds = await service.listWorlds();
    return { worlds: worlds.map((w, index) => ({ index, name: w.name, folder: w.folder, path: w.path })) };
  }

  /** Builds the addon and installs it into a Minecraft Bedrock world. */
  public async installAddonToWorld(worldRef: string, settings?: Partial<AddonExportSettings>): Promise<unknown> {
    if (!this.hasService(WorldInstallService.NAME)) throw new Error("World install is unavailable in this environment.");
    const service = Container.resolve<WorldInstallService>(WorldInstallService.NAME);
    const worlds = await service.listWorlds();
    if (worlds.length === 0) throw new Error("No Minecraft Bedrock worlds were found on this machine.");
    const world =
      worlds.find(w => w.name === worldRef || w.path === worldRef || w.folder === worldRef) ??
      (/^\d+$/.test(worldRef.trim()) ? worlds[Number(worldRef.trim())] : undefined);
    if (!world) {
      throw new Error(
        `No world matches "${worldRef}". Available worlds: ${worlds.map((w, i) => `${i}: ${w.name}`).join(", ")}.`
      );
    }
    const exporter = Container.resolve<AddonExportService>(AddonExportService.NAME);
    const merged: AddonExportSettings = { ...exporter.defaults(), ...(settings ?? {}) };
    const result = await exporter.build(merged);
    const installed = await service.install(result, world);
    return {
      installed: true,
      world: world.name,
      packsWritten: installed.packs,
      filename: result.filename,
      warnings: result.warnings
    };
  }

  // ------------------------------------------------------------ notifications

  /** Raises a user-facing notification through the notification center (rate-limited). */
  public notifyUser(title: string, body?: string, priority: "normal" | "high" = "normal"): unknown {
    if (!this.hasService(NotificationService.NAME)) {
      return { delivered: false, reason: "Notification center is unavailable in this environment." };
    }
    const service = Container.resolve<NotificationService>(NotificationService.NAME);
    const notification = service.notify({
      category: "system",
      title,
      body,
      important: priority === "high",
      fromAgent: true
    });
    return { delivered: notification !== null, id: notification?.id ?? null, title };
  }

  // ---------------------------------------------------------------- helpers

  private cleanName(name: string | undefined, fallback: string): string {
    const raw = (name ?? fallback).trim();
    if (!raw) throw new Error("Element name cannot be empty.");
    if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(raw)) {
      throw new Error(
        `Invalid element name "${raw}". Use letters, digits, underscores, dots or dashes, starting with a letter or underscore.`
      );
    }
    return raw;
  }

  private uniqueSiblingName(parent: ElementNode, base: string): string {
    const taken = new Set(parent.children.map(child => child.name));
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}_${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base}_${nanoid(4)}`;
  }

  private countNodes(root: ElementNode): number {
    let count = 0;
    const walk = (node: ElementNode): void => {
      count += 1;
      for (const child of node.children) walk(child);
    };
    walk(root);
    return count;
  }

  private depth(root: ElementNode): number {
    let max = 0;
    const walk = (node: ElementNode, depth: number): void => {
      max = Math.max(max, depth);
      for (const child of node.children) walk(child, depth + 1);
    };
    walk(root, 0);
    return max;
  }

  private schemaFor(typeId: string): PropertySchema {
    const type = ElementRegistry.get().get(typeId);
    return type ? type.schema() : new PropertySchema();
  }
}

/** Exposed for tests that want to check schema-level validation directly. */
export { validateAgainstSchema };

/** Re-exported so tests can build node data without importing ElementNode separately. */
export type { ElementNodeData };
