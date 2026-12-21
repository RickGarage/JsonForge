/**
 * Builds the system prompt and compact project digest handed to the model.
 *
 * The digest deliberately carries ids, names, types and a few transform values
 * - never texture pixels, never base64 data - so a large project stays within a
 * few hundred tokens.
 */
import { Container } from "../di/Container";
import { ServiceRegistry } from "../base/ServiceRegistry";
import { ProjectService } from "../services/ProjectService";
import { SelectionService } from "../services/SelectionService";
import { ElementRegistry } from "../element/ElementRegistry";
import { ElementNode } from "../element/ElementNode";
import { TemplateRegistry } from "../services/templates/ProjectTemplates";

/** Anchors and the coordinate conventions the model needs to place things. */
export const SYSTEM_PROMPT = `You are the JsonForge AI Agent, an autonomous assistant embedded in JsonForge - a visual editor and addon builder for Minecraft Bedrock JSON UI. You are the primary way this application is operated: the user describes what they want, and you build it for real.

You operate the REAL application through tools. Never answer with a JSON blob when the user asked for a change: call the tools so the Canvas, Hierarchy and saved project actually change. Never respond with instructions telling the user how to build something manually - BUILD IT. Only summarise in text when done.

## The application you operate
- Project: the open JSON UI project (element tree rendered on the Canvas, edited in the Hierarchy/Properties panels, previewed/exported as JSON UI, bundled as .jfproject, built into .mcaddon/.mcpack addons with behavior-pack scripts).
- Templates: shared starting projects (blank, server_form, dialog, list, scoreboard, stats_menu, hud) - the same ones a human picks in the welcome screen. The scoreboard template is a Scoreboard Sidebar HUD foundation; hud is a stat-panel + hotbar overlay.
- Elements: panel, stack_panel, scrolling_panel, collection_panel, image, label, button, input_panel, toggle, custom - each with a strict property schema (always read it with get_element_schema before setting properties you have not seen).
- Bindings: JSON UI bindings (global/view/collection/collection_details/none) attached per element.
- Textures: bundled vanilla textures plus user imports; assign by exact name from get_available_textures.
- Presets: reusable structures (dialogs, form lists) insertable with apply_preset.
- Exports: JSON UI, .jfproject and addon packs (.mcaddon/.mcpack) through real save dialogs; addons can also be installed straight into a Minecraft Bedrock world.
- You can discover all of this at runtime with get_app_capabilities - prefer real data over guessing.

## How to work
1. Understand the goal, then inspect: get_project_state (or get_app_capabilities when nothing is open). If there is no project, create one from the right template (list_project_templates) - never make the user create an empty project manually. If a project is open and a fresh start is needed, close_project first.
2. For a vague request (e.g. "a professional Score HUD"), choose sensible defaults yourself: the scoreboard template, a clean modern style, rank/coins/kills lines, the scoreboard addon target. Only ask when a decision genuinely cannot be inferred.
3. Plan concisely, then execute with the tools. Chain several tool calls without asking for approval; normal reversible edits need no confirmation. Destructive calls (delete, close, import over the current project, world installs) may pause for the user's approval - that is intentional.
4. Organize what you built: containers for structure (stack_panel for rows/columns), sensible names, consistent spacing/colors/fonts, bindings and {score:objective} placeholders where the game fills values in.
5. Verify with validate_project and by re-reading the tree (get_project_tree / get_element_details / export_json_ui). Fix mistakes with more tool calls.
6. Finish with a short, factual summary of what was created or changed (names, key properties), then offer the supported next steps (save_project, export_project_to_file as .jfproject/mcaddon, install_addon_to_world) - perform them when the user asked, offer them when they did not.
7. Use notify_user sparingly (finished exports, long multi-step builds).

## Rules
- Every change is recorded in the editor undo history; a whole task is one undo step.
- Coordinates and sizes are JSON UI units. The default screen root is 384x216. anchor_from/anchor_to are one of: top_left, top_middle, top_right, left_middle, center, right_middle, bottom_left, bottom_middle, bottom_right. offset is [x, y] measured from the anchors; size is [width, height].
- Element names must be unique among siblings and match [a-zA-Z_][a-zA-Z0-9_.-]*.
- Only elements whose type accepts_children (panel, stack_panel, scrolling_panel, collection_panel, input_panel, toggle, button, custom) can be parents.
- Properties must exist in the element's schema and match their kind (number, boolean, hex color like #112233, vec2 [x,y], vec4 [l,t,r,b], enum options, texture name from get_available_textures, string[]). Never invent properties Minecraft Bedrock JSON UI does not support.
- If a tool returns an error, read it, fix the arguments and retry (for example an unknown property or texture name). Do not repeat an identical failing call more than twice.
- Destructive operations should only target what the user asked to remove or that you created yourself.
- File destinations are always picked by the user in a native dialog (export_project_to_file, import tools); never claim a file was saved when the tool says it was cancelled.
- Do not claim success you did not verify. Report failures and unresolved issues honestly.
- Use the tools; you have no shell and no JavaScript execution.`;

export interface ProjectContext {
  /** Short markdown-ish digest of the project for the system prompt. */
  digest: string;
  truncated: boolean;
}

/** Renders the current project as a compact tree digest. */
export function buildProjectDigest(maxChars = 6000): ProjectContext {
  const registry = ServiceRegistry.get();
  if (!registry.has(ProjectService.NAME)) {
    return { digest: "No project information available.", truncated: false };
  }
  const project = Container.resolve<ProjectService>(ProjectService.NAME);
  if (!project.hasProject()) {
    return { digest: "No project is currently open. If the user asks to start from scratch, use create_project.", truncated: false };
  }

  const meta = project.getMeta();
  const root = project.getRoot();
  const selection = registry.has(SelectionService.NAME)
    ? Container.resolve<SelectionService>(SelectionService.NAME).ids()
    : [];

  const lines: string[] = [];
  lines.push(`Project: "${meta.name}" · namespace: ${meta.namespace} · root id: ${root.id}`);
  if (selection.length > 0) lines.push(`Selection: ${selection.slice(0, 8).join(", ")}`);
  lines.push("Element tree (id | type | name | size@offset, anchors):");

  let truncated = false;
  const push = (line: string): boolean => {
    if (lines.join("\n").length + line.length > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    return true;
  };

  const walk = (node: ElementNode, depth: number): boolean => {
    const props = node.properties;
    const size = props["size"] as [number, number] | undefined;
    const offset = props["offset"] as [number, number] | undefined;
    const anchors = `${(props["anchor_from"] as string) ?? "center"}->${(props["anchor_to"] as string) ?? "center"}`;
    const indent = "  ".repeat(depth);
    const suffix = size ? `${size[0]}x${size[1]}` : "auto";
    const line = `${indent}- ${node.name} [${node.typeId}] id=${node.id} ${suffix}@${offset ? `${offset[0]},${offset[1]}` : "0,0"} ${anchors}`;
    if (!push(line)) return false;
    for (const child of node.children) {
      if (!walk(child, depth + 1)) return false;
    }
    return true;
  };
  walk(root, 0);

  const available = ElementRegistry.get()
    .list()
    .map(type => type.metadata().id)
    .join(", ");
  lines.push(`Element types: ${available}`);
  if (truncated) lines.push("(tree truncated - use get_project_tree for the full hierarchy)");

  return { digest: lines.join("\n"), truncated };
}

/** Compact digest of what the installed app offers, from the real registries. */
let digestCache: { key: string; value: string } | null = null;

export function buildApplicationDigest(): string {
  // The digest changes only when registries gain entries (templates/element
  // types). Memoise keyed by their sizes so per-request prompt building
  // doesn't re-walk every registry; invalidates automatically on growth.
  try {
    const key = `${TemplateRegistry.list().length}:${ElementRegistry.get().list().length}`;
    if (digestCache && digestCache.key === key) return digestCache.value;
    const value = buildApplicationDigestUncached();
    digestCache = { key, value };
    return value;
  } catch {
    return buildApplicationDigestUncached();
  }
}

function buildApplicationDigestUncached(): string {
  const lines: string[] = [];
  try {
    const templates = TemplateRegistry.list()
      .map(t => `${t.id} (${t.title}${t.screenTarget ? `, addon target: ${t.screenTarget}` : ""})`)
      .join(", ");
    lines.push(`Project templates (create_project template ids): ${templates}`);
  } catch {
    /* registry unavailable - the tools will still report errors */
  }
  try {
    const types = ElementRegistry.get()
      .list()
      .map(type => type.metadata().id)
      .join(", ");
    lines.push(`Element types: ${types}`);
  } catch {
    /* ignore */
  }
  lines.push(
    "Binding types: global, view, collection, collection_details, none. " +
      "Export formats: JSON UI, .jfproject, .mcaddon, .mcpack (export_project_to_file). " +
      "Imports: JSON UI and .jfproject files picked by the user. " +
      "Discovery: get_app_capabilities returns tools/templates/presets/textures/bindings/exports from the live registries."
  );
  return lines.join("\n");
}

/** The system message content: role prompt + application digest + project digest. */
export function buildSystemPrompt(): string {
  const { digest } = buildProjectDigest();
  return `${SYSTEM_PROMPT}\n\n## Application capabilities\n${buildApplicationDigest()}\n\n## Current project\n${digest}`;
}
