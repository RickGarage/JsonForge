/**
 * AI-first behaviour against the real services: capability discovery from
 * the registries, the shared template registry, the mandatory Score HUD
 * scenario (fresh start -> agent creates the project from the Scoreboard
 * Sidebar template -> edits -> validates -> exports -> one Undo reverts the
 * edits), the full project lifecycle, presets, canvas control, file
 * exports/imports through the (faked) file picker, world installs and
 * agent notifications.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { ProjectController } from "../ProjectController";
import { TemplateRegistry } from "../../services/templates/ProjectTemplates";
import { coreServices, fakeFiles, fakeWorlds, installCoreServices, notifications } from "./testServices";
import { ToolRegistry } from "../tools/ToolRegistry";
import { createBuiltinTools } from "../tools/BuiltinTools";
import { AgentService } from "../AgentService";
import { AiChatRequest, AiMessage, AiStreamEvent, AiToolCall } from "../types";
import { ToolContext } from "../tools/types";

const ctx: ToolContext = { runId: "test-run" };

async function setup() {
  await installCoreServices(true);
  const { project, history, selection } = coreServices();
  project.close();
  history.clear();
  const controller = new ProjectController({ notify: () => {} });
  const tools = new ToolRegistry();
  tools.registerAll(createBuiltinTools(controller));
  controller.setToolNamesProvider(() => tools.names());
  return { project, history, selection, controller, tools };
}

function toolResults(request: AiChatRequest): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const message of request.messages) {
    if (message.role !== "tool" || typeof message.content !== "string") continue;
    try {
      const parsed = JSON.parse(message.content) as { result?: Record<string, unknown> };
      if (parsed.result) out.push(parsed.result);
    } catch {
      /* not a tool result */
    }
  }
  return out;
}

function findByName(node: Record<string, unknown>, name: string): Record<string, unknown> | null {
  if (node["name"] === name) return node;
  for (const child of (node["children"] as Array<Record<string, unknown>>) ?? []) {
    const found = findByName(child, name);
    if (found) return found;
  }
  return null;
}

function call(id: string, name: string, args: unknown): AiToolCall {
  return { id, name, arguments: args };
}

/**
 * Stateful fake model for the Score HUD scenario: it reads the tool results
 * fed back in the conversation (like a real model reading ids) and decides
 * the next calls. Turns: discover -> create from scoreboard template ->
 * read tree -> edit -> validate/export -> final text. Keyed off the number
 * of tool results in the conversation so far.
 */
function scoreHudModel() {
  const requests: AiChatRequest[] = [];
  const transport = (_providerId: string, request: AiChatRequest) => {
    requests.push(request);
    const results = toolResults(request);
    const toolMessageCount = (request.messages as AiMessage[]).filter(m => m.role === "tool").length;
    let calls: AiToolCall[] = [];
    let text: string | null = null;

    if (toolMessageCount === 0) {
      calls = [
        call("c1", "get_app_capabilities", { section: "templates" }),
        call("c2", "list_project_templates", {})
      ];
    } else if (toolMessageCount < 3) {
      // capabilities + templates answered -> create from the scoreboard template
      calls = [
        call("c3", "create_project", {
          name: "PrimeScoreHUD",
          namespace: "prime_score",
          template: "scoreboard"
        })
      ];
    } else if (toolMessageCount < 4) {
      calls = [call("c4", "get_project_tree", {})];
    } else if (toolMessageCount < 6) {
      // tree read: locate the sidebar + title ids, then edit them
      const treeResult = results.find(r => "tree" in r) as { tree: Record<string, unknown> } | undefined;
      const sidebar = treeResult?.tree ? findByName(treeResult.tree, "sidebar") : null;
      const title = treeResult?.tree ? findByName(treeResult.tree, "sidebar_title") : null;
      const sidebarId = sidebar?.["id"] as string;
      const titleId = title?.["id"] as string;
      calls = [
        call("c5", "update_element_properties", {
          elementId: titleId,
          properties: { text: "PRIME SCORE" }
        }),
        call("c6", "add_element", {
          typeId: "label",
          name: "coins_value",
          parentId: sidebarId,
          properties: {
            text: "Coins: {score:coins}",
            size: [90, 10],
            offset: [4, 66],
            anchor_from: "top_left",
            anchor_to: "top_left",
            color: "#ffd166",
            shadow: true
          }
        })
      ];
    } else if (toolMessageCount < 9) {
      const added = results.find(r => r["name"] === "coins_value");
      const coinsId = added?.["id"] as string;
      calls = [
        call("c7", "set_element_bindings", {
          elementId: coinsId,
          bindings: [
            {
              binding_name: "#coins",
              binding_type: "global",
              source_property_name: "#coins",
              target_property_name: "text"
            }
          ]
        }),
        call("c8", "validate_project", {}),
        call("c9", "export_json_ui", {})
      ];
    } else {
      text = "Score HUD built and validated.";
    }

    return (async function* () {
      if (text) {
        yield { type: "text-delta", delta: text } satisfies AiStreamEvent;
        yield { type: "done", finishReason: "stop" } satisfies AiStreamEvent;
      } else {
        yield { type: "tool-calls", calls } satisfies AiStreamEvent;
        yield { type: "done", finishReason: "tool_calls" } satisfies AiStreamEvent;
      }
    })();
  };
  return { transport, requests };
}

describe("capability discovery", () => {
  beforeEach(async () => {
    await setup();
  });

  it("reports templates, elements, tools and exports from the real registries", async () => {
    const { controller, tools } = await setup();
    const caps = controller.getAppCapabilities() as Record<string, unknown>;
    const templates = caps["templates"] as Array<Record<string, unknown>>;
    expect(templates.map(t => t["id"])).toEqual(
      expect.arrayContaining(["blank", "server_form", "dialog", "list", "scoreboard", "stats_menu", "hud"])
    );
    const scoreboard = templates.find(t => t["id"] === "scoreboard")!;
    expect(scoreboard["screenTarget"]).toBe("scoreboard");

    const elementTypes = caps["elementTypes"] as Array<Record<string, unknown>>;
    expect(elementTypes.map(t => t["id"])).toEqual(
      expect.arrayContaining(["panel", "label", "button", "stack_panel", "scrolling_panel", "image"])
    );

    const toolNames = caps["tools"] as string[];
    for (const expected of [
      "get_app_capabilities",
      "create_project",
      "export_project_to_file",
      "install_addon_to_world",
      "apply_preset",
      "set_element_bindings",
      "notify_user"
    ]) {
      expect(toolNames).toContain(expected);
    }
    expect(toolNames).toEqual(tools.names());

    const exports = caps["exports"] as Array<Record<string, unknown>>;
    expect(exports.map(e => e["format"])).toEqual(
      expect.arrayContaining(["json-ui", "jfproject", "mcaddon", "mcpack"])
    );
    expect(caps["application"]).toMatchObject({ name: "JsonForge" });
  });

  it("supports section filters and schema validation", async () => {
    const { controller, tools } = await setup();
    const templatesOnly = controller.getAppCapabilities("templates") as Record<string, unknown>;
    expect(templatesOnly["templates"]).toBeDefined();
    expect(templatesOnly["textures"]).toBeUndefined();
    expect(templatesOnly["elementTypes"]).toBeUndefined();

    const bad = await tools.execute("get_app_capabilities", { section: "nope" }, ctx);
    expect(bad.ok).toBe(false);
  });
});

describe("shared template registry", () => {
  it("exposes every welcome-screen template to the agent", () => {
    expect(TemplateRegistry.ids()).toEqual([
      "blank",
      "server_form",
      "dialog",
      "list",
      "scoreboard",
      "stats_menu",
      "hud"
    ]);
    const scoreboard = TemplateRegistry.require("scoreboard").build();
    const sidebar = scoreboard.children.find(c => c.name === "sidebar")!;
    expect(sidebar).toBeDefined();
    const texts = sidebar.children.map(c => String(c.properties["text"] ?? ""));
    expect(texts.join(" ")).toContain("Coins");
    expect(texts.join(" ")).toContain("Kills");

    const hud = TemplateRegistry.require("hud").build();
    const hotbar = hud.children.find(c => c.name === "hotbar")!;
    expect(hotbar.children).toHaveLength(9);
  });

  it("rejects unknown templates with the available list", () => {
    expect(() => TemplateRegistry.require("nope")).toThrow(/Unknown template "nope".*scoreboard/);
  });
});

describe("Score HUD end-to-end (fresh start, agent only)", () => {
  beforeEach(async () => {
    await setup();
  });

  it("builds a validated PrimeScoreHUD from the scoreboard template and undoes/redoes as one task", async () => {
    const { project, history, controller, tools } = await setup();
    expect(project.hasProject()).toBe(false); // completely fresh state

    const model = scoreHudModel();
    const agent = new AgentService({
      transport: model.transport,
      registry: tools,
      onTaskStart: (runId, label) => controller.beginTask(runId, label),
      onTaskEnd: runId => controller.endTask(runId)
    });
    agent.setProvider("provider-1");
    await agent.send(
      "Create a professional Minecraft Bedrock Score HUD project. I want a beautiful scoreboard sidebar with player statistics, coins, kills, and a clean modern layout."
    );

    const snap = agent.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.error).toBeNull();

    // Actual project data changed: created from the scoreboard template.
    expect(project.hasProject()).toBe(true);
    const meta = project.getMeta();
    expect(meta.name).toBe("PrimeScoreHUD");
    expect(meta.namespace).toBe("prime_score");
    const root = project.getRoot();
    const sidebar = root.children.find(c => c.name === "sidebar")!;
    expect(sidebar).toBeDefined();
    const title = sidebar.children.find(c => c.name === "sidebar_title")!;
    expect(title.properties["text"]).toBe("PRIME SCORE");
    const coins = sidebar.children.find(c => c.name === "coins_value")!;
    expect(coins).toBeDefined();
    expect(String(coins.properties["text"])).toContain("{score:coins}");

    // Binding configured through the agent tool.
    const bindings = controller.getElementBindings(coins.id) as { bindings: Array<Record<string, unknown>> };
    expect(bindings.bindings).toHaveLength(1);
    expect(bindings.bindings[0]["binding_name"]).toBe("#coins");

    // Rendered JSON UI + validation results are real.
    const exported = controller.exportJsonUi() as { text: string };
    expect(exported.text).toContain("prime_score");
    expect(exported.text).toContain("PRIME SCORE");
    expect(exported.text).toContain("{score:coins}");
    const validation = controller.validateProject() as { valid: boolean; issues: unknown[] };
    expect(validation.valid).toBe(true);

    // The whole agent task is one undo step (create stays, edits revert).
    history.undo();
    const afterUndo = project.getRoot();
    const sidebarAfter = afterUndo.children.find(c => c.name === "sidebar")!;
    expect(sidebarAfter.children.find(c => c.name === "coins_value")).toBeUndefined();
    expect(sidebarAfter.children.find(c => c.name === "sidebar_title")!.properties["text"]).toBe("MY SERVER");

    history.redo();
    const sidebarRedo = project.getRoot().children.find(c => c.name === "sidebar")!;
    const coinsRedo = sidebarRedo.children.find(c => c.name === "coins_value")!;
    expect(coinsRedo).toBeDefined();
    expect(sidebarRedo.children.find(c => c.name === "sidebar_title")!.properties["text"]).toBe("PRIME SCORE");
    const restored = controller.getElementBindings(coinsRedo.id) as { bindings: unknown[] };
    expect(restored.bindings).toHaveLength(1);
  });
});

describe("project lifecycle, presets, canvas, files, worlds, notifications", () => {
  beforeEach(async () => {
    await setup();
  });

  it("saves, lists recents, closes and reopens a project", async () => {
    const { project, controller, tools } = await setup();
    controller.createProject("Lifecycle", "lifecycle_ns", "blank");

    const saved = await tools.execute("save_project", {}, ctx);
    expect(saved.ok).toBe(true);

    const recents = (await tools.execute("list_recent_projects", {}, ctx)).data as {
      projects: Array<{ id: string; name: string }>;
    };
    expect(recents.projects.map(p => p.name)).toContain("Lifecycle");
    const id = recents.projects[0].id;

    const closed = await tools.execute("close_project", {}, ctx);
    expect(closed.ok).toBe(true);
    expect(project.hasProject()).toBe(false);

    const opened = await tools.execute("open_recent_project", { projectId: id }, ctx);
    expect(opened.ok).toBe(true);
    expect(project.hasProject()).toBe(true);
    expect(project.getMeta().name).toBe("Lifecycle");
  });

  it("applies a preset as ordinary editable elements (undoable)", async () => {
    const { project, controller, tools, history } = await setup();
    controller.createProject("Presets", "preset_ns", "blank");
    const listed = (await tools.execute("list_presets", {}, ctx)).data as { presets: Array<{ id: string }> };
    expect(listed.presets.map(p => p.id)).toContain("preset:dialog");

    const applied = (await tools.execute("apply_preset", { presetId: "preset:dialog" }, ctx)).data as {
      name: string;
      typeId: string;
    };
    expect(applied.typeId).toBe("panel");
    expect(project.getRoot().children.some(c => c.name === applied.name)).toBe(true);

    history.undo();
    expect(project.getRoot().children.some(c => c.name === applied.name)).toBe(false);
  });

  it("controls canvas view and aligns the selection", async () => {
    const { controller, tools } = await setup();
    controller.createProject("Canvas", "canvas_ns", "blank");
    const panel = (await tools.execute("add_element", { typeId: "panel", name: "box", properties: { size: [100, 80] } }, ctx)).data as { id: string };
    const l1 = (await tools.execute("add_element", { typeId: "label", name: "l1", parentId: panel.id, properties: { text: "a", size: [40, 10], offset: [10, 5], anchor_from: "top_left", anchor_to: "top_left" } }, ctx)).data as { id: string };
    const l2 = (await tools.execute("add_element", { typeId: "label", name: "l2", parentId: panel.id, properties: { text: "b", size: [40, 10], offset: [20, 25], anchor_from: "top_left", anchor_to: "top_left" } }, ctx)).data as { id: string };

    const view = (await tools.execute("set_canvas_view", { zoom: 2, showGrid: false }, ctx)).data as Record<string, unknown>;
    expect(view["zoom"]).toBe(2);
    expect(view["showGrid"]).toBe(false);
    const fetched = (await tools.execute("get_canvas_view", {}, ctx)).data as Record<string, unknown>;
    expect(fetched["zoom"]).toBe(2);

    await tools.execute("select_elements", { elementIds: [l1.id, l2.id] }, ctx);
    const aligned = (await tools.execute("align_elements", { mode: "left" }, ctx)).data as { aligned: number };
    expect(aligned.aligned).toBe(2);
    const details = controller.getElementDetails(l2.id) as { properties: Record<string, unknown> };
    const offset = details.properties["offset"] as [number, number];
    expect(offset[0]).toBe(0);
  });

  it("exports through the file picker and imports a JSON UI file", async () => {
    const { project, controller, tools } = await setup();
    controller.createProject("Files", "files_ns", "blank");
    await tools.execute("add_element", { typeId: "label", name: "hello_label", properties: { text: "Hello" } }, ctx);

    const files = fakeFiles();
    const exported = (await tools.execute("export_project_to_file", { format: "json-ui" }, ctx)).data as Record<
      string,
      unknown
    >;
    expect(exported["saved"]).toBe(true);
    expect(files.saved).toHaveLength(1);
    expect(files.saved[0].content).toContain("files_ns");

    files.cancelNextSave = true;
    const cancelled = (await tools.execute("export_project_to_file", { format: "jfproject" }, ctx)).data as Record<
      string,
      unknown
    >;
    expect(cancelled["saved"]).toBe(false);
    expect(cancelled["cancelled"]).toBe(true);
    expect(files.saved).toHaveLength(1);

    files.openResult = {
      handle: { kind: "file", name: "imported.json" },
      content: JSON.stringify({
        namespace: "imported_ns",
        root: {
          type: "panel",
          size: [200, 100],
          controls: [{ imported_title: { type: "label", text: "Imported!" } }]
        }
      })
    };
    const imported = (await tools.execute("import_json_ui", {}, ctx)).data as Record<string, unknown>;
    expect(imported["imported"]).toBe(true);
    expect(project.getMeta().namespace).toBe("imported_ns");
    const texts: string[] = [];
    const walk = (node: typeof project extends never ? never : ReturnType<typeof project.getRoot>) => {
      texts.push(String(node.properties["text"] ?? ""));
      node.children.forEach(walk);
    };
    walk(project.getRoot());
    expect(texts.join(" ")).toContain("Imported!");
  });

  it("assigns and removes textures through the tools", async () => {
    const { controller, tools } = await setup();
    controller.createProject("Textures", "tex_ns", "blank");
    const image = (await tools.execute("add_element", { typeId: "image", name: "pic" }, ctx)).data as { id: string };

    const ok = await tools.execute(
      "assign_texture",
      { elementId: image.id, texture: "textures/ui/test_texture" },
      ctx
    );
    expect(ok.ok).toBe(true);

    const bad = await tools.execute(
      "assign_texture",
      { elementId: image.id, texture: "textures/ui/does_not_exist" },
      ctx
    );
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("Unknown texture");
  });

  it("lists worlds and installs an addon into one", async () => {
    const { controller, tools } = await setup();
    controller.createProject("Worlds", "world_ns", "scoreboard");
    const worlds = (await tools.execute("list_worlds", {}, ctx)).data as {
      worlds: Array<{ name: string }>;
    };
    expect(worlds.worlds.map(w => w.name)).toContain("Prime World");

    const installed = (await tools.execute(
      "install_addon_to_world",
      { world: "Prime World", packName: "PrimeScoreHUD", screenTarget: "scoreboard" },
      ctx
    )).data as Record<string, unknown>;
    expect(installed["installed"]).toBe(true);
    expect(fakeWorlds().installs).toHaveLength(1);
    expect(fakeWorlds().installs[0].world).toBe("Prime World");
  });

  it("notify_user delivers through the notification center, rate-limited", async () => {
    const { tools } = await setup();
    const first = (await tools.execute("notify_user", { title: "Export finished", body: "PrimeScoreHUD.mcaddon" }, ctx))
      .data as Record<string, unknown>;
    expect(first["delivered"]).toBe(true);
    const items = notifications().list();
    expect(items.some(i => i.title === "Export finished")).toBe(true);
    expect(notifications().unreadCount()).toBeGreaterThan(0);

    const second = (await tools.execute("notify_user", { title: "Again right away" }, ctx)).data as Record<
      string,
      unknown
    >;
    expect(second["delivered"]).toBe(false);
  });
});
