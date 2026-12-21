/**
 * The built-in tool catalog handed to the AI agent.
 *
 * Each tool is a thin, validated wrapper over `ProjectController`; the
 * description text is what the model reads to decide when to use it, so it
 * names the tool's neighbours and the common mistakes.
 */
import { ProjectController } from "../ProjectController";
import { TemplateRegistry } from "../../services/templates/ProjectTemplates";
import { createAppTools } from "./AppTools";
import { ANCHORS, ToolContext, ToolDefinition, ToolResult, errorResult, okResult } from "./types";

const ANCHOR_ENUM = [...ANCHORS];

function buildProjectTools(controller: ProjectController): ToolDefinition[] {
  return [
    {
      name: "get_project_state",
      description:
        "Get metadata and summary of the currently open JsonForge project: name, namespace, root element, element count, current selection and undo/redo availability.",
      mutating: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => okResult(controller.getProjectState())
    },
    {
      name: "get_project_tree",
      description:
        "Get the element hierarchy of the current project as a nested tree of {id, typeId, name, children}. Use this to see what exists before editing.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          maxDepth: { type: "integer", minimum: 1, maximum: 50, description: "How deep to descend. Default 12." }
        },
        additionalProperties: false
      },
      handler: args => okResult(controller.getProjectTree((args["maxDepth"] as number | undefined) ?? 12))
    },
    {
      name: "create_project",
      description:
        "Create a brand new project from a template in the shared template registry. Only works when no project is currently open (use close_project first if one is). Templates: blank (empty 384x216 screen), server_form (dialog form scaffold), dialog (centered dialog), list (scrolling form buttons), scoreboard (Scoreboard Sidebar HUD - use for score HUDs), stats_menu (scoreboard stats form), hud (HUD stat panel + hotbar). Use list_project_templates for details; the result reports the template's natural addon screenTarget.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1, description: "Project display name" },
          namespace: { type: "string", description: "JSON UI namespace, e.g. custom_namespace" },
          template: {
            type: "string",
            enum: TemplateRegistry.ids(),
            description: "Template id from the shared registry, default blank"
          }
        },
        required: ["name"],
        additionalProperties: false
      },
      handler: args =>
        okResult(
          controller.createProject(
            args["name"] as string,
            (args["namespace"] as string | undefined) ?? "custom_namespace",
            (args["template"] as string | undefined) ?? "blank"
          )
        )
    },
    {
      name: "rename_project",
      description: "Rename the current project.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", minLength: 1 } },
        required: ["name"],
        additionalProperties: false
      },
      handler: args => okResult(controller.renameProject(args["name"] as string))
    },
    {
      name: "set_project_namespace",
      description: "Set the JSON UI namespace of the current project (letters, digits, underscores).",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { namespace: { type: "string", minLength: 1 } },
        required: ["namespace"],
        additionalProperties: false
      },
      handler: args => okResult(controller.setProjectNamespace(args["namespace"] as string))
    }
  ];
}

function buildElementTools(controller: ProjectController): ToolDefinition[] {
  return [
    {
      name: "get_element_types",
      description:
        "List every element type JsonForge can create (panel, stack_panel, scrolling_panel, image, label, button, ...) with whether it accepts children.",
      mutating: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => okResult(controller.getElementTypes())
    },
    {
      name: "get_element_schema",
      description:
        "Get the property schema of one element type: every valid property key, its kind, default value, options and min/max. Always check this before setting properties.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { typeId: { type: "string", description: "Element type id, e.g. panel, label, button" } },
        required: ["typeId"],
        additionalProperties: false
      },
      handler: args => okResult(controller.getElementSchema(args["typeId"] as string))
    },
    {
      name: "get_element_details",
      description:
        "Get full details of one element by id: its type, parent, path, properties, children and bindings.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { elementId: { type: "string" } },
        required: ["elementId"],
        additionalProperties: false
      },
      handler: args => okResult(controller.getElementDetails(args["elementId"] as string))
    },
    {
      name: "add_element",
      description:
        "Add a new element to the project. Returns its id, name and properties. Omit parentId to add under the project root. The parent type must accept children. Properties are validated against the element schema.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          typeId: { type: "string", description: "Element type id, e.g. panel, image, label, button, stack_panel" },
          name: { type: "string", description: "Unique element name (letters, digits, _ . -)" },
          parentId: { type: "string", description: "Parent element id; defaults to the project root" },
          index: { type: "integer", minimum: 0, description: "Insertion index among siblings; defaults to the end" },
          properties: {
            type: "object",
            description: "Initial property values keyed by property name",
            additionalProperties: true
          }
        },
        required: ["typeId"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(
            controller.addElement({
              typeId: args["typeId"] as string,
              name: args["name"] as string | undefined,
              parentId: args["parentId"] as string | undefined,
              index: args["index"] as number | undefined,
              properties: (args["properties"] as Record<string, unknown> | undefined) ?? {}
            })
          );
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "delete_element",
      description:
        "Delete one or more elements by id (their children are deleted with them). The project root cannot be deleted. This is destructive - prefer confirming the id first.",
      mutating: true,
      destructive: true,
      inputSchema: {
        type: "object",
        properties: {
          elementIds: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description: "Ids of elements to delete"
          }
        },
        required: ["elementIds"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(controller.deleteElement(args["elementIds"] as string[]));
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "duplicate_element",
      description: "Duplicate an element (with its children). Optionally place the copy under another parent or give it a name.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          parentId: { type: "string", description: "Parent for the copy; defaults to the source parent" },
          name: { type: "string", description: "Name for the copy; defaults to <name>_copy" }
        },
        required: ["elementId"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(
            controller.duplicateElement(
              args["elementId"] as string,
              args["parentId"] as string | undefined,
              args["name"] as string | undefined
            )
          );
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "rename_element",
      description: "Rename an element. Names must be unique among siblings.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          name: { type: "string", minLength: 1 }
        },
        required: ["elementId", "name"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(controller.renameElement(args["elementId"] as string, args["name"] as string));
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "move_element",
      description:
        "Move an element under a different parent and/or to a different index among its siblings. Cannot move into its own descendant.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          parentId: { type: "string", description: "New parent element id" },
          index: { type: "integer", minimum: 0, description: "Target index among the new parent's children; defaults to the end" }
        },
        required: ["elementId", "parentId"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(
            controller.moveElement(
              args["elementId"] as string,
              args["parentId"] as string,
              args["index"] as number | undefined
            )
          );
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "reorder_elements",
      description:
        "Set the exact child order of a parent. childIds must list every current child id exactly once, in the desired order. Use get_element_details to read the current children.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          parentId: { type: "string" },
          childIds: { type: "array", items: { type: "string" }, minItems: 1 }
        },
        required: ["parentId", "childIds"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(controller.reorderElements(args["parentId"] as string, args["childIds"] as string[]));
        } catch (error) {
          return errorResult(message(error));
        }
      }
    }
  ];
}

function buildPropertyTools(controller: ProjectController): ToolDefinition[] {
  return [
    {
      name: "get_element_properties",
      description: "Get an element's current property values together with the schema of valid properties for its type.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { elementId: { type: "string" } },
        required: ["elementId"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(controller.getElementProperties(args["elementId"] as string));
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "update_element_properties",
      description:
        "Set one or more properties on one element. Keys must be valid for the element's schema and values must match their kinds. Returns the updated properties.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          properties: {
            type: "object",
            additionalProperties: true,
            description: "Map of property key to value, e.g. { \"size\": [100, 20], \"alpha\": 0.5 }"
          }
        },
        required: ["elementId", "properties"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(
            controller.updateElementProperties(
              args["elementId"] as string,
              args["properties"] as Record<string, unknown>
            )
          );
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "update_multiple_elements",
      description:
        "Apply property changes to several elements at once. Each update is validated against its element's schema. Useful for aligning a row of buttons or applying the same style to a group.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          updates: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                elementId: { type: "string" },
                properties: { type: "object", additionalProperties: true }
              },
              required: ["elementId", "properties"],
              additionalProperties: false
            }
          }
        },
        required: ["updates"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(
            controller.updateMultipleElements(
              args["updates"] as Array<{ elementId: string; properties: Record<string, unknown> }>
            )
          );
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "set_element_anchor",
      description:
        "Set anchor_from and/or anchor_to on an element. Anchors: top_left, top_middle, top_right, left_middle, center, right_middle, bottom_left, bottom_middle, bottom_right.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          anchorFrom: { type: "string", enum: ANCHOR_ENUM },
          anchorTo: { type: "string", enum: ANCHOR_ENUM, description: "Optional; defaults to the same as anchorFrom" }
        },
        required: ["elementId", "anchorFrom"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(
            controller.setElementAnchor(
              args["elementId"] as string,
              args["anchorFrom"] as string,
              args["anchorTo"] as string | undefined
            )
          );
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "set_element_size",
      description: "Set an element's size as [width, height] in JSON UI units.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          size: {
            type: "array",
            items: { type: "number" },
            minItems: 2,
            maxItems: 2,
            description: "[width, height]"
          }
        },
        required: ["elementId", "size"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(controller.setElementSize(args["elementId"] as string, args["size"] as [number, number]));
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "set_element_offset",
      description: "Set an element's offset as [x, y] in JSON UI units, relative to its anchors.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          offset: {
            type: "array",
            items: { type: "number" },
            minItems: 2,
            maxItems: 2,
            description: "[x, y]"
          }
        },
        required: ["elementId", "offset"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(
            controller.setElementOffset(args["elementId"] as string, args["offset"] as [number, number])
          );
        } catch (error) {
          return errorResult(message(error));
        }
      }
    }
  ];
}

function buildEditorTools(controller: ProjectController): ToolDefinition[] {
  return [
    {
      name: "get_selected_elements",
      description: "Get the ids and names of elements currently selected in the editor.",
      mutating: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => okResult(controller.getSelectedElements())
    },
    {
      name: "select_elements",
      description: "Change the editor selection to the given element ids. Pass an empty array to clear the selection.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          elementIds: { type: "array", items: { type: "string" }, description: "Element ids; empty clears the selection" }
        },
        required: ["elementIds"],
        additionalProperties: false
      },
      handler: args => {
        try {
          return okResult(controller.selectElements(args["elementIds"] as string[]));
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "undo",
      description: "Undo the last command in the editor history (including changes made by the agent).",
      mutating: true,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => {
        try {
          return okResult(controller.undo());
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "redo",
      description: "Redo the last undone command in the editor history.",
      mutating: true,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => {
        try {
          return okResult(controller.redo());
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "get_available_textures",
      description:
        "List texture names that can be assigned to texture properties (uploaded textures, bundled vanilla textures and preset styles).",
      mutating: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => okResult(controller.getAvailableTextures())
    },
    {
      name: "get_available_bindings",
      description: "List the bindings attached to elements in the current project and the valid binding_type values.",
      mutating: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => {
        try {
          return okResult(controller.getAvailableBindings());
        } catch (error) {
          return errorResult(message(error));
        }
      }
    }
  ];
}

function buildExportTools(controller: ProjectController): ToolDefinition[] {
  return [
    {
      name: "export_json_ui",
      description:
        "Render the current project to Minecraft Bedrock JSON UI text (the same output as the JSON UI preview / File > Export JSON UI). Returns both the structured json and the formatted text.",
      mutating: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: () => {
        try {
          return okResult(controller.exportJsonUi());
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "export_jfproject",
      description:
        "Bundle the current project into .jfproject text (element tree, bindings, textures). Use this when the user asks for the bundled project file content; saving to disk is done through the editor's File menu or provided by the user.",
      mutating: false,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => {
        try {
          return okResult(await controller.exportJfProject());
        } catch (error) {
          return errorResult(message(error));
        }
      }
    },
    {
      name: "build_addon",
      description:
        "Build a Minecraft addon pack (.mcaddon or .mcpack) from the current project using the existing AddonExportService. Optional settings: packName, screenName, screenTarget (form|hud|scoreboard), triggerItem, scriptApi (1.x|2.x), scaleMode (fit|absolute). Returns the filename, included files, warnings and base64 archive data.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          packName: { type: "string" },
          screenName: { type: "string" },
          screenTarget: { type: "string", enum: ["form", "hud", "scoreboard"] },
          triggerItem: { type: "string" },
          scriptApi: { type: "string", enum: ["1.x", "2.x"] },
          scaleMode: { type: "string", enum: ["fit", "absolute"] },
          sidebarObjective: { type: "string" }
        },
        additionalProperties: false
      },
      handler: async args => {
        try {
          return okResult(await controller.buildAddon(args));
        } catch (error) {
          return errorResult(message(error));
        }
      }
    }
  ];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Builds the full list of built-in tools bound to a controller. */
export function createBuiltinTools(controller: ProjectController): ToolDefinition[] {
  const tools = [
    ...buildProjectTools(controller),
    ...buildElementTools(controller),
    ...buildPropertyTools(controller),
    ...buildEditorTools(controller),
    ...buildExportTools(controller),
    ...createAppTools(controller)
  ];
  // Every tool runs under the task's run id so all mutations of one agent
  // request are recorded in the same history transaction (one Undo step).
  return tools.map(tool => ({
    ...tool,
    handler: (args: Record<string, unknown>, ctx: ToolContext) =>
      controller.withTask(ctx?.runId, () => tool.handler(args, ctx))
  }));
}

/** Names of the tools that mutate the project (for UI badges and tests). */
export const MUTATING_TOOL_NAMES = new Set<string>([
  "create_project",
  "rename_project",
  "set_project_namespace",
  "add_element",
  "delete_element",
  "duplicate_element",
  "rename_element",
  "move_element",
  "reorder_elements",
  "update_element_properties",
  "update_multiple_elements",
  "set_element_anchor",
  "set_element_size",
  "set_element_offset",
  "undo",
  "redo",
  "open_recent_project",
  "save_project",
  "close_project",
  "apply_preset",
  "set_element_bindings",
  "clear_element_bindings",
  "assign_texture",
  "import_texture",
  "remove_texture",
  "align_elements",
  "import_json_ui",
  "import_jfproject",
  "install_addon_to_world"
]);

export type { ToolResult };
