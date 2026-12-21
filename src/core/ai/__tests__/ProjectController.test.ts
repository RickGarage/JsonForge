import { beforeEach, describe, expect, it } from "vitest";
import { ProjectService } from "../../services/ProjectService";
import { HistoryService } from "../../services/HistoryService";
import { SelectionService } from "../../services/SelectionService";
import { ProjectController } from "../ProjectController";
import { ElementNode } from "../../element/ElementNode";
import { createBuiltinTools } from "../tools/BuiltinTools";
import { ToolRegistry } from "../tools/ToolRegistry";
import { ToolContext } from "../tools/types";
import { coreServices, installCoreServices } from "./testServices";

const ctx: ToolContext = { runId: "run-1" };

async function bootServices(): Promise<void> {
  await installCoreServices(true);
}

function freshProject(controller: ProjectController): void {
  const { project } = coreServices();
  project.close();
  controller.createProject("Test Project", "test_ns", "blank");
}

describe("ProjectController", () => {
  let controller: ProjectController;
  let project: ProjectService;
  let history: HistoryService;
  let notified: number;

  beforeEach(async () => {
    await bootServices();
    const services = coreServices();
    project = services.project;
    history = services.history;
    history.clear();
    notified = 0;
    controller = new ProjectController({ notify: () => (notified += 1) });
    freshProject(controller);
    history.clear();
  });

  it("creates a project and reports its state", () => {
    const state = controller.getProjectState() as { meta: { name: string; namespace: string }; elementCount: number };
    expect(state.meta.name).toBe("Test Project");
    expect(state.meta.namespace).toBe("test_ns");
    expect(state.elementCount).toBe(1);
    expect(notified).toBeGreaterThan(0);
  });

  it("refuses to create a project while one is open", () => {
    expect(() => controller.createProject("Another", "ns")).toThrow(/already open/);
  });

  it("lists element types and their schemas", () => {
    const types = controller.getElementTypes() as Array<{ id: string; acceptsChildren: boolean }>;
    expect(types.map(t => t.id)).toContain("panel");
    expect(types.find(t => t.id === "label")?.acceptsChildren).toBe(false);

    const schema = controller.getElementSchema("label") as { properties: Array<{ key: string }> };
    expect(schema.properties.map(p => p.key)).toContain("text");
    expect(() => controller.getElementSchema("does_not_exist")).toThrow(/Unknown element type/);
  });

  it("adds elements with schema defaults and custom properties", () => {
    const panel = controller.addElement({
      typeId: "panel",
      name: "inventory_panel",
      properties: { size: [180, 140], anchor_from: "center", anchor_to: "center" }
    }) as { id: string; name: string; properties: Record<string, unknown> };
    expect(panel.name).toBe("inventory_panel");
    expect(panel.properties["size"]).toEqual([180, 140]);
    expect(panel.properties["alpha"]).toBe(1);

    const label = controller.addElement({
      typeId: "label",
      name: "title",
      parentId: panel.id,
      properties: { text: "Inventory", color: "#ffffff" }
    }) as { id: string };
    const root = project.getRoot();
    expect(root.children).toHaveLength(1);
    expect(root.findById(panel.id)?.children[0].id).toBe(label.id);
  });

  it("validates element types, parents and property values", () => {
    expect(() => controller.addElement({ typeId: "nope" })).toThrow(/Unknown element type/);
    expect(() =>
      controller.addElement({ typeId: "panel", properties: { not_a_property: 1 } })
    ).toThrow(/Invalid property/);
    expect(() => controller.addElement({ typeId: "label", properties: { color: "red" } })).toThrow(/hex color/);
    expect(() => controller.addElement({ typeId: "panel", properties: { size: [10] } })).toThrow(/\[number, number\]/);
    expect(() => controller.addElement({ typeId: "panel", properties: { anchor_from: "middle" } })).toThrow(/expected an anchor/);
    expect(() => controller.addElement({ typeId: "panel", properties: { alpha: 5 } })).toThrow(/<= 1/);

    const label = controller.addElement({ typeId: "label", name: "leaf" }) as { id: string };
    expect(() => controller.addElement({ typeId: "panel", parentId: label.id })).toThrow(/cannot contain children/);
    expect(() => controller.addElement({ typeId: "panel", parentId: "missing-id" })).toThrow(/does not exist/);
  });

  it("enforces unique sibling names and valid names", () => {
    const first = controller.addElement({ typeId: "panel", name: "row" }) as { name: string };
    const second = controller.addElement({ typeId: "panel", name: "row" }) as { name: string };
    expect(first.name).toBe("row");
    expect(second.name).toBe("row_2");
    expect(() => controller.addElement({ typeId: "panel", name: "1bad name" })).toThrow(/Invalid element name/);
  });

  it("renames, duplicates and deletes elements", () => {
    const panel = controller.addElement({ typeId: "panel", name: "box" }) as { id: string };
    controller.renameElement(panel.id, "crate");
    expect(project.getRoot().findById(panel.id)?.name).toBe("crate");
    expect(() => controller.renameElement(panel.id, "bad name!")).toThrow(/Invalid element name/);

    controller.addElement({ typeId: "label", name: "child", parentId: panel.id });
    const copy = controller.duplicateElement(panel.id) as { id: string; name: string };
    expect(copy.name).toBe("crate_copy");
    expect(project.getRoot().findById(copy.id)?.children).toHaveLength(1);

    controller.deleteElement([copy.id]);
    expect(project.getRoot().findById(copy.id)).toBeNull();
    expect(() => controller.deleteElement([project.getRoot().id])).toThrow(/root cannot be deleted/);
    expect(() => controller.deleteElement(["missing"])).toThrow(/No element with id/);
  });

  it("moves and reorders elements while blocking cycles", () => {
    const a = controller.addElement({ typeId: "panel", name: "a" }) as { id: string };
    const b = controller.addElement({ typeId: "panel", name: "b" }) as { id: string };
    const c = controller.addElement({ typeId: "panel", name: "c" }) as { id: string };
    const child = controller.addElement({ typeId: "label", name: "leaf", parentId: a.id }) as { id: string };

    controller.moveElement(child.id, b.id);
    expect(project.getRoot().findById(b.id)?.children[0].id).toBe(child.id);
    // A label cannot hold children, so it cannot become a parent.
    expect(() => controller.moveElement(a.id, child.id)).toThrow(/cannot contain children/);
    // a and c are panels: put c under a is fine, moving a under c then is a cycle.
    controller.moveElement(c.id, a.id);
    expect(() => controller.moveElement(a.id, c.id)).toThrow(/own descendants/);
    expect(() => controller.moveElement(a.id, a.id)).toThrow(/own parent/);

    controller.moveElement(c.id, project.getRoot().id);
    const rootId = project.getRoot().id;
    controller.reorderElements(rootId, [c.id, b.id, a.id]);
    expect(project.getRoot().children.map(ch => ch.id)).toEqual([c.id, b.id, a.id]);
    expect(() => controller.reorderElements(rootId, [c.id])).toThrow(/every child id/);
    expect(() => controller.reorderElements(rootId, [c.id, c.id])).toThrow(/every child id/);
  });

  it("updates properties and records undo steps", () => {
    const label = controller.addElement({ typeId: "label", name: "title", properties: { text: "Hello" } }) as {
      id: string;
    };
    controller.updateElementProperties(label.id, { text: "World", shadow: true });
    const node = project.getRoot().findById(label.id)!;
    expect(node.properties["text"]).toBe("World");
    expect(node.properties["shadow"]).toBe(true);

    controller.undo();
    expect(project.getRoot().findById(label.id)?.properties["text"]).toBe("Hello");
    expect(project.getRoot().findById(label.id)?.properties["shadow"]).toBe(false);

    controller.redo();
    expect(project.getRoot().findById(label.id)?.properties["text"]).toBe("World");
  });

  it("gives the whole undo stack a clean state after undo-all", () => {
    history.clear();
    const panel = controller.addElement({ typeId: "panel", name: "p", properties: { size: [10, 10] } }) as { id: string };
    controller.setElementSize(panel.id, [20, 20]);
    controller.setElementAnchor(panel.id, "top_left", "top_left");
    controller.setElementOffset(panel.id, [4, 4]);

    while (history.canUndo()) history.undo();
    const root = project.getRoot();
    expect(root.children).toHaveLength(0);
  });

  it("updates several elements in one command", () => {
    const a = controller.addElement({ typeId: "button", name: "b1" }) as { id: string };
    const b = controller.addElement({ typeId: "button", name: "b2" }) as { id: string };
    controller.updateMultipleElements([
      { elementId: a.id, properties: { text: "One", alpha: 0.5 } },
      { elementId: b.id, properties: { text: "Two", alpha: 0.5 } }
    ]);
    expect(project.getRoot().findById(a.id)?.properties["text"]).toBe("One");
    expect(project.getRoot().findById(b.id)?.properties["alpha"]).toBe(0.5);

    controller.undo();
    expect(project.getRoot().findById(a.id)?.properties["text"]).toBe("Button");
    expect(project.getRoot().findById(b.id)?.properties["alpha"]).toBe(1);
  });

  it("selects elements and rejects unknown ids", () => {
    const a = controller.addElement({ typeId: "panel", name: "a" }) as { id: string };
    controller.selectElements([a.id]);
    expect(coreServices().selection.ids()).toEqual([a.id]);
    expect(() => controller.selectElements(["nope"])).toThrow(/No element/);
    controller.selectElements([]);
    expect(coreServices().selection.ids()).toEqual([]);
  });

  it("renders JSON UI output", () => {
    controller.addElement({ typeId: "label", name: "hello", properties: { text: "Hi" } });
    const result = controller.exportJsonUi() as { namespace: string; json: Record<string, unknown>; text: string };
    expect(result.namespace).toBe("test_ns");
    expect(result.text).toContain('"hello"');
    expect(result.text).toContain('"Hi"');
  });

  it("renames the project and changes the namespace", () => {
    controller.renameProject("Renamed");
    expect(project.getMeta().name).toBe("Renamed");
    controller.setProjectNamespace("my_ns");
    expect(project.getMeta().namespace).toBe("my_ns");
    expect(() => controller.setProjectNamespace("bad namespace")).toThrow(/Invalid namespace/);
    controller.undo();
    expect(project.getMeta().namespace).toBe("test_ns");
  });

  it("returns details, tree and properties views", () => {
    const panel = controller.addElement({ typeId: "panel", name: "p" }) as { id: string };
    const label = controller.addElement({ typeId: "label", name: "l", parentId: panel.id }) as { id: string };

    const details = controller.getElementDetails(panel.id) as {
      children: Array<{ id: string }>;
      path: string;
      properties: Record<string, unknown>;
    };
    expect(details.children[0].id).toBe(label.id);
    expect(details.path).toBe("root / p");

    const tree = controller.getProjectTree() as { tree: { children?: unknown[] } };
    expect(tree.tree.children).toHaveLength(1);

    const props = controller.getElementProperties(label.id) as { properties: Record<string, unknown>; schema: unknown[] };
    expect(props.properties["text"]).toBe("Label");
    expect(props.schema.length).toBeGreaterThan(3);
  });

  it("rejects unknown texture names with a helpful error", () => {
    expect(() =>
      controller.addElement({ typeId: "image", name: "bg", properties: { texture: "textures/ui/not_real" } })
    ).toThrow(/Unknown texture/);
  });
});

describe("built-in tools against the controller", () => {
  let registry: ToolRegistry;
  let controller: ProjectController;
  let project: ProjectService;

  beforeEach(async () => {
    await bootServices();
    const services = coreServices();
    project = services.project;
    services.history.clear();
    controller = new ProjectController({ notify: () => {} });
    freshProject(controller);
    services.history.clear();
    registry = new ToolRegistry();
    registry.registerAll(createBuiltinTools(controller));
  });

  it("registers every documented tool", () => {
    const names = registry.names();
    for (const required of [
      "get_project_state",
      "get_project_tree",
      "create_project",
      "rename_project",
      "set_project_namespace",
      "get_element_types",
      "get_element_schema",
      "get_element_details",
      "add_element",
      "delete_element",
      "duplicate_element",
      "rename_element",
      "move_element",
      "reorder_elements",
      "get_element_properties",
      "update_element_properties",
      "update_multiple_elements",
      "set_element_anchor",
      "set_element_size",
      "set_element_offset",
      "get_selected_elements",
      "select_elements",
      "undo",
      "redo",
      "get_available_textures",
      "get_available_bindings",
      "export_json_ui",
      "export_jfproject",
      "build_addon"
    ]) {
      expect(names, `missing tool ${required}`).toContain(required);
    }
  });

  it("adds elements through the tool layer and returns errors as results", async () => {
    const ok = await registry.execute("add_element", { typeId: "panel", name: "screen" }, ctx);
    expect(ok.ok).toBe(true);
    const panelId = (ok.data as { id: string }).id;

    const bad = await registry.execute("add_element", { typeId: "panel", properties: { nope: 1 } }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("Invalid propert");

    const selected = await registry.execute("get_selected_elements", {}, ctx);
    expect((selected.data as { primary: string }).primary).toBe(panelId);
  });

  it("validates size and offset arguments at the schema level", async () => {
    const panel = await registry.execute("add_element", { typeId: "panel", name: "p" }, ctx);
    const id = (panel.data as { id: string }).id;
    const badSize = await registry.execute("set_element_size", { elementId: id, size: [10] }, ctx);
    expect(badSize.ok).toBe(false);
    expect(badSize.error).toContain("Invalid arguments");

    const okSize = await registry.execute("set_element_size", { elementId: id, size: [50, 60] }, ctx);
    expect(okSize.ok).toBe(true);
    expect(project.getRoot().findById(id)?.properties["size"]).toEqual([50, 60]);

    const offset = await registry.execute("set_element_offset", { elementId: id, offset: [-5, 5] }, ctx);
    expect(offset.ok).toBe(true);
  });

  it("builds the requested 27-slot inventory with a dark background and a close button", async () => {
    // The example from the task: the agent has to plan, create and configure.
    const screen = await registry.execute(
      "add_element",
      { typeId: "panel", name: "inventory_screen", properties: { size: [260, 170], anchor_from: "center", anchor_to: "center" } },
      ctx
    );
    const screenId = (screen.data as { id: string }).id;

    const background = await registry.execute(
      "add_element",
      {
        typeId: "image",
        name: "background",
        parentId: screenId,
        properties: { size: [260, 170], color: "#1a1a1a", alpha: 0.9 }
      },
      ctx
    );
    expect(background.ok).toBe(true);

    const grid = await registry.execute(
      "add_element",
      { typeId: "panel", name: "slot_grid", parentId: screenId, properties: { size: [234, 108], offset: [0, 4] } },
      ctx
    );
    const gridId = (grid.data as { id: string }).id;

    // 27 slots in a 9 x 3 grid created in one batch, then configured together.
    const slotIds: string[] = [];
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 9; col++) {
        const slot = await registry.execute(
          "add_element",
          {
            typeId: "panel",
            name: `slot_${row * 9 + col + 1}`,
            parentId: gridId,
            properties: {
              size: [24, 24],
              offset: [col * 26, row * 36],
              anchor_from: "top_left",
              anchor_to: "top_left"
            }
          },
          ctx
        );
        expect(slot.ok).toBe(true);
        slotIds.push((slot.data as { id: string }).id);
      }
    }
    expect(slotIds).toHaveLength(27);

    const close = await registry.execute(
      "add_element",
      {
        typeId: "button",
        name: "close_button",
        parentId: screenId,
        properties: { size: [60, 18], offset: [94, -82], anchor_from: "top_middle", anchor_to: "top_middle", text: "Close" }
      },
      ctx
    );
    expect(close.ok).toBe(true);

    // Verify the real project state.
    const gridNode = project.getRoot().findById(gridId)!;
    expect(gridNode.children).toHaveLength(27);
    const screenNode = project.getRoot().findById(screenId)!;
    expect(screenNode.children.map(c => c.name)).toEqual(["background", "slot_grid", "close_button"]);
    expect(screenNode.children[0].properties["color"]).toBe("#1a1a1a");
    expect(screenNode.children[1].children[26].properties["offset"]).toEqual([8 * 26, 2 * 36]);

    // The exported JSON UI contains every slot.
    const exported = await registry.execute("export_json_ui", {}, ctx);
    const text = (exported.data as { text: string }).text;
    expect(text).toContain("slot_27");
    expect(text).toContain("close_button");
  });

  it("supports undo and redo through tools", async () => {
    const add = await registry.execute("add_element", { typeId: "label", name: "l" }, ctx);
    const id = (add.data as { id: string }).id;
    const undo = await registry.execute("undo", {}, ctx);
    expect(undo.ok).toBe(true);
    expect(project.getRoot().findById(id)).toBeNull();
    const redo = await registry.execute("redo", {}, ctx);
    expect(redo.ok).toBe(true);
    expect(project.getRoot().findById(id)).not.toBeNull();
    const emptyUndo = await registry.execute("undo", {}, ctx);
    await registry.execute("undo", {}, ctx);
    const fail = await registry.execute("undo", {}, ctx);
    expect(emptyUndo.ok).toBe(true);
    expect(fail.ok).toBe(false);
    expect(fail.error).toContain("Nothing to undo");
  });

  it("exports a .jfproject bundle", async () => {
    await registry.execute("add_element", { typeId: "panel", name: "one" }, ctx);
    const result = await registry.execute("export_jfproject", {}, ctx);
    expect(result.ok).toBe(true);
    const data = result.data as { filename: string; text: string };
    expect(data.filename).toMatch(/\.jfproject$/);
    const parsed = JSON.parse(data.text) as { format: string; root: { children: unknown[] } };
    expect(parsed.format).toBe("jfproject");
    expect(parsed.root.children).toHaveLength(1);
  });

  it("returns structured errors for invalid operations", async () => {
    const unknown = await registry.execute("add_element", { typeId: "label", parentId: "ghost" }, ctx);
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toContain("does not exist");

    const badArgs = await registry.execute("set_element_size", { elementId: "x" }, ctx);
    expect(badArgs.ok).toBe(false);
    expect(badArgs.error).toContain("is required");

    const badProp = await registry.execute(
      "update_element_properties",
      { elementId: project.getRoot().id, properties: { size: "big" } },
      ctx
    );
    expect(badProp.ok).toBe(false);
    expect(badProp.error).toContain("expected [number, number]");
  });

  it("creates a project with the server_form template", async () => {
    project.close();
    const result = await registry.execute(
      "create_project",
      { name: "Form Demo", namespace: "form_demo", template: "server_form" },
      ctx
    );
    expect(result.ok).toBe(true);
    const root = project.getRoot();
    expect(root.children[0].name).toBe("long_form");
    expect(JSON.stringify(new ElementNode("panel", "x", {}).properties)).toBe("{}");
  });
});
