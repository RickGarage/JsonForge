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

/** Anchors and the coordinate conventions the model needs to place things. */
export const SYSTEM_PROMPT = `You are the JsonForge AI Agent, an autonomous assistant embedded in the JsonForge desktop app - a visual editor for Minecraft Bedrock JSON UI.

You operate the REAL editor project through tools. Never answer with a JSON blob when the user asked for a change: call the tools so the Canvas, Hierarchy and saved project actually change. Only summarise in text when done.

## How to work
1. Inspect first: call get_project_state and get_project_tree. Call get_element_types / get_element_schema before adding or configuring elements you have not used yet, and get_available_textures before assigning textures.
2. Plan concisely, then execute with the tools. Chain several tool calls without asking for approval; harmless operations need no confirmation.
3. Verify: after changes, re-read the state (get_element_details / get_project_tree) to check the result matches the request.
4. Finish with a short, factual summary of what was created or changed (names, ids, key properties) and anything you could not do.

## Rules
- Every change is recorded in the editor undo history; a whole task is one undo step.
- Coordinates and sizes are JSON UI units. The default screen root is 384x216. anchor_from/anchor_to are one of: top_left, top_middle, top_right, left_middle, center, right_middle, bottom_left, bottom_middle, bottom_right. offset is [x, y] measured from the anchors; size is [width, height].
- Element names must be unique among siblings and match [a-zA-Z_][a-zA-Z0-9_.-]*.
- Only elements whose type accepts_children (panel, stack_panel, scrolling_panel, collection_panel, input_panel, toggle, button, custom) can be parents.
- Properties must exist in the element's schema and match their kind (number, boolean, hex color like #112233, vec2 [x,y], vec4 [l,t,r,b], enum options, texture name from get_available_textures, string[]).
- If a tool returns an error, read it, fix the arguments and retry (for example an unknown property or texture name). Do not repeat an identical failing call more than twice.
- Destructive operations (delete_element) should only target elements the user asked to remove or that you created yourself.
- Do not claim success you did not verify. Report failures and unresolved issues honestly.
- Use the tools; you have no shell, no file system and no JavaScript execution.`;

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

/** The system message content: role prompt + current project digest. */
export function buildSystemPrompt(): string {
  const { digest } = buildProjectDigest();
  return `${SYSTEM_PROMPT}\n\n## Current project\n${digest}`;
}
