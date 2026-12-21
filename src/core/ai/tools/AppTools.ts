/**
 * Application-level tools for the agent: capability discovery, project
 * lifecycle (templates, recents, save/open/close), presets, bindings,
 * textures, canvas view control, validation, file exports/imports through
 * real file pickers, world installs and user notifications.
 *
 * Every handler is a thin validated wrapper over `ProjectController`; file
 * destinations are always chosen by the user through the platform file
 * picker - the model never gets a raw filesystem path to write to.
 */
import { ProjectController } from "../ProjectController";
import { AddonExportSettings } from "../../services/AddonExportService";
import { ToolDefinition, errorResult, okResult } from "./types";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import { ToolResult } from "./types";

async function wrap<T>(fn: () => T | Promise<T>): Promise<ToolResult> {
  try {
    return okResult(await fn());
  } catch (error) {
    return errorResult(message(error));
  }
}

const ADDON_SETTINGS_SCHEMA: Record<string, unknown> = {
  packName: { type: "string" },
  screenName: { type: "string" },
  screenTarget: { type: "string", enum: ["form", "hud", "scoreboard"] },
  triggerItem: { type: "string" },
  scriptApi: { type: "string", enum: ["1.x", "2.x"] },
  scaleMode: { type: "string", enum: ["fit", "absolute"] },
  sidebarObjective: { type: "string" },
  showObjectiveTitle: { type: "boolean" },
  showScoreRows: { type: "boolean" }
};

function addonSettings(args: Record<string, unknown>): Partial<AddonExportSettings> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(ADDON_SETTINGS_SCHEMA)) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out as Partial<AddonExportSettings>;
}

const emptySchema = { type: "object" as const, properties: {}, additionalProperties: false };

export function createAppTools(controller: ProjectController): ToolDefinition[] {
  return [
    // ------------------------------------------------------------ discovery
    {
      name: "get_app_capabilities",
      description:
        "Discover what this JsonForge installation can do: registered tools, element types, project templates, presets, textures, binding types, import/export formats and whether a project is open. Optional section filter: tools | elements | templates | presets | textures | bindings | exports (default all). Call this first when unsure what is available.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          section: {
            type: "string",
            enum: ["all", "tools", "elements", "templates", "presets", "textures", "bindings", "exports"],
            description: "Which section to return; default all"
          }
        },
        additionalProperties: false
      },
      handler: args => wrap(() => controller.getAppCapabilities((args["section"] as string | undefined) ?? "all"))
    },
    {
      name: "list_project_templates",
      description:
        "List the project templates the app can instantiate (blank, server_form, dialog, list, scoreboard, stats_menu, hud) with descriptions and suggested names/namespaces. The scoreboard template is the right foundation for score HUDs; hud for HUD overlays.",
      mutating: false,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.listProjectTemplates())
    },
    {
      name: "list_recent_projects",
      description: "List projects saved locally (most recent first) with their ids. Use open_recent_project to load one.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", minimum: 1, maximum: 100 } },
        additionalProperties: false
      },
      handler: args => wrap(() => controller.listRecentProjects((args["limit"] as number | undefined) ?? 20))
    },

    // ------------------------------------------------------------- lifecycle
    {
      name: "open_recent_project",
      description:
        "Open a saved project by id (from list_recent_projects), replacing the one currently in memory. Destructive when a project is open - only the project in memory is replaced; saved data is untouched.",
      mutating: true,
      destructive: true,
      inputSchema: {
        type: "object",
        properties: { projectId: { type: "string", minLength: 1 } },
        required: ["projectId"],
        additionalProperties: false
      },
      handler: args => wrap(() => controller.openRecentProject(args["projectId"] as string))
    },
    {
      name: "save_project",
      description:
        "Save the current project to the app's local project storage (the same store the welcome screen reads). After saving, the project shows up in Recent projects.",
      mutating: true,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.saveProject())
    },
    {
      name: "close_project",
      description:
        "Close the current project and return to the empty start state. Any unsaved in-memory changes are lost (saved storage is untouched). Required before create_project when a project is already open.",
      mutating: true,
      destructive: true,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.closeProject())
    },

    // --------------------------------------------------------------- presets
    {
      name: "list_presets",
      description:
        "List reusable structures from the preset library (dialog panels, form lists, ...) with ids, labels and descriptions. Use apply_preset to insert one.",
      mutating: false,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.listPresets())
    },
    {
      name: "apply_preset",
      description:
        "Insert a preset structure (from list_presets) under a parent element (default: project root). The preset's elements become normal editable project elements.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          presetId: { type: "string", minLength: 1 },
          parentId: { type: "string", description: "Parent element id; defaults to the project root" }
        },
        required: ["presetId"],
        additionalProperties: false
      },
      handler: args =>
        wrap(() => controller.applyPreset(args["presetId"] as string, args["parentId"] as string | undefined))
    },

    // -------------------------------------------------------------- bindings
    {
      name: "get_element_bindings",
      description:
        "Get the JSON UI bindings attached to one element and the valid binding_type values (global, view, collection, collection_details, none).",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { elementId: { type: "string" } },
        required: ["elementId"],
        additionalProperties: false
      },
      handler: args => wrap(() => controller.getElementBindings(args["elementId"] as string))
    },
    {
      name: "set_element_bindings",
      description:
        "Replace the bindings of one element. Each binding needs binding_name; binding_type is one of global, view, collection, collection_details, none. Optional: source_property_name, target_property_name, source_control_name, binding_collection_name.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          bindings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                binding_name: { type: "string" },
                binding_type: { type: "string", enum: ["global", "view", "collection", "collection_details", "none"] },
                source_property_name: { type: "string" },
                target_property_name: { type: "string" },
                source_control_name: { type: "string" },
                binding_collection_name: { type: "string" }
              },
              required: ["binding_name"],
              additionalProperties: false
            }
          }
        },
        required: ["elementId", "bindings"],
        additionalProperties: false
      },
      handler: args =>
        wrap(() => controller.setElementBindings(args["elementId"] as string, args["bindings"]))
    },
    {
      name: "clear_element_bindings",
      description: "Remove all bindings from one element. Undoable.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { elementId: { type: "string" } },
        required: ["elementId"],
        additionalProperties: false
      },
      handler: args => wrap(() => controller.clearElementBindings(args["elementId"] as string))
    },

    // -------------------------------------------------------------- textures
    {
      name: "assign_texture",
      description:
        "Assign a texture (by exact name from get_available_textures) to an element's texture property by setting that property through the editor history.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          texture: { type: "string", minLength: 1, description: "Exact texture name" }
        },
        required: ["elementId", "texture"],
        additionalProperties: false
      },
      handler: args => wrap(() => controller.assignTexture(args["elementId"] as string, args["texture"] as string))
    },
    {
      name: "import_texture",
      description:
        "Ask the user to pick an image file (native file picker) and import it into the texture library. Returns the imported texture's name/id for use with assign_texture.",
      mutating: true,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.importTextureFromDialog())
    },
    {
      name: "remove_texture",
      description:
        "Remove a user-imported texture from the library by id or exact name. Bundled textures cannot be removed. Destructive.",
      mutating: true,
      destructive: true,
      inputSchema: {
        type: "object",
        properties: { textureId: { type: "string", minLength: 1, description: "Texture id or exact name" } },
        required: ["textureId"],
        additionalProperties: false
      },
      handler: args => wrap(() => controller.removeTexture(args["textureId"] as string))
    },

    // ---------------------------------------------------------------- canvas
    {
      name: "get_canvas_view",
      description:
        "Get the current canvas/editor view state: zoom, pan, grid visibility and size, snap-to-grid, edit/preview mode, rulers/outlines and the current selection.",
      mutating: false,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.getCanvasView())
    },
    {
      name: "set_canvas_view",
      description:
        "Change canvas view settings: zoom (0.1-8), showGrid, snapToGrid, gridSize, viewMode (edit|preview), canvasMode (select|pan|marquee), uiScale, showRulers, showOutlines. Omit fields to leave them unchanged.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          zoom: { type: "number", minimum: 0.1, maximum: 8 },
          showGrid: { type: "boolean" },
          snapToGrid: { type: "boolean" },
          gridSize: { type: "integer", minimum: 1 },
          viewMode: { type: "string", enum: ["edit", "preview"] },
          canvasMode: { type: "string", enum: ["select", "pan", "marquee"] },
          uiScale: { type: "number", minimum: 0.5, maximum: 8 },
          showRulers: { type: "boolean" },
          showOutlines: { type: "boolean" }
        },
        additionalProperties: false
      },
      handler: args =>
        wrap(() =>
          controller.setCanvasView({
            zoom: args["zoom"] as number | undefined,
            showGrid: args["showGrid"] as boolean | undefined,
            snapToGrid: args["snapToGrid"] as boolean | undefined,
            gridSize: args["gridSize"] as number | undefined,
            viewMode: args["viewMode"] as "edit" | "preview" | undefined,
            canvasMode: args["canvasMode"] as "select" | "pan" | "marquee" | undefined,
            uiScale: args["uiScale"] as number | undefined,
            showRulers: args["showRulers"] as boolean | undefined,
            showOutlines: args["showOutlines"] as boolean | undefined
          })
        )
    },
    {
      name: "align_elements",
      description:
        "Align the currently selected elements inside their parents. Modes: left, center-h, right, top, center-v, bottom (same as the canvas toolbar alignment). One undo step.",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["left", "center-h", "right", "top", "center-v", "bottom"] }
        },
        required: ["mode"],
        additionalProperties: false
      },
      handler: args => wrap(() => controller.alignSelected(args["mode"] as string))
    },

    // ------------------------------------------------------------ validation
    {
      name: "validate_project",
      description:
        "Validate the current project: element names, duplicate sibling names, unknown element types, missing texture references, orphaned bindings, and whether the JSON UI renders. Returns a list of issues instead of failing.",
      mutating: false,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.validateProject())
    },

    // -------------------------------------------------------- files & exports
    {
      name: "export_project_to_file",
      description:
        "Save an export of the current project to a file the user picks (native save dialog). Formats: json-ui (Minecraft JSON UI .json), jfproject (JsonForge bundle), mcaddon / mcpack (built addon archive). Optional filename and addon settings (packName, screenName, screenTarget form|hud|scoreboard, triggerItem, scriptApi 1.x|2.x, scaleMode fit|absolute, sidebarObjective, showObjectiveTitle, showScoreRows).",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["json-ui", "jfproject", "mcaddon", "mcpack"] },
          filename: { type: "string", description: "Suggested file name in the save dialog" },
          ...ADDON_SETTINGS_SCHEMA
        },
        required: ["format"],
        additionalProperties: false
      },
      handler: args =>
        wrap(() =>
          controller.exportToFile({
            format: args["format"] as "json-ui" | "jfproject" | "mcaddon" | "mcpack",
            filename: args["filename"] as string | undefined,
            settings: addonSettings(args)
          })
        )
    },
    {
      name: "import_json_ui",
      description:
        "Import a Minecraft Bedrock JSON UI file the user picks, replacing the project currently in memory with the imported UI. Destructive: use only when the user asked to import.",
      mutating: true,
      destructive: true,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.importJsonUiFromDialog())
    },
    {
      name: "import_jfproject",
      description:
        "Open a .jfproject bundle (or project outline) the user picks, replacing the project currently in memory. Destructive: use only when the user asked to open/import a file.",
      mutating: true,
      destructive: true,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.importJfProjectFromDialog())
    },

    // ------------------------------------------------------ worlds & notify
    {
      name: "list_worlds",
      description:
        "List Minecraft Bedrock worlds found on this machine (name, folder, path) that addons can be installed into.",
      mutating: false,
      inputSchema: emptySchema,
      handler: () => wrap(() => controller.listWorlds())
    },
    {
      name: "install_addon_to_world",
      description:
        "Build an addon from the current project and install it into a Minecraft Bedrock world (world name, folder, path or index from list_worlds). Writes real files into the world - only when the user asked for it. Optional addon settings like export_project_to_file.",
      mutating: true,
      destructive: true,
      inputSchema: {
        type: "object",
        properties: {
          world: { type: "string", description: "World name, folder, path or index from list_worlds" },
          ...ADDON_SETTINGS_SCHEMA
        },
        required: ["world"],
        additionalProperties: false
      },
      handler: args =>
        wrap(() => controller.installAddonToWorld(args["world"] as string, addonSettings(args)))
    },
    {
      name: "notify_user",
      description:
        "Show the user a notification in JsonForge (and as a desktop notification when enabled). Use sparingly: finished exports, long tasks completing, or something genuinely needing attention. Rate-limited by the app.",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1 },
          body: { type: "string" },
          priority: { type: "string", enum: ["normal", "high"] }
        },
        required: ["title"],
        additionalProperties: false
      },
      handler: args =>
        wrap(() =>
          controller.notifyUser(
            args["title"] as string,
            args["body"] as string | undefined,
            (args["priority"] as "normal" | "high" | undefined) ?? "normal"
          )
        )
    }
  ];
}
