/**
 * Human-readable one-liners for tool activities shown in the agent panel.
 *
 * Kept separate from the tool implementations so the tool handlers stay
 * transport-free and this can be unit tested on plain result objects.
 */
import { ToolResult } from "./tools/types";

type Args = Record<string, unknown>;

function str(args: Args, key: string, fallback = ""): string {
  const value = args[key];
  return typeof value === "string" ? value : fallback;
}

function num(args: Args, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" ? value : undefined;
}

/** e.g. `panel_background · panel · 180x140` */
export function summarizeToolResult(name: string, args: Args, result: ToolResult): string | undefined {
  if (!result.ok) return undefined;
  const data = (result.data ?? {}) as Record<string, unknown>;
  switch (name) {
    case "add_element": {
      const size = (data["properties"] as Record<string, unknown> | undefined)?.["size"];
      const sizeText = Array.isArray(size) ? ` ${size[0]}x${size[1]}` : "";
      return `${String(data["name"] ?? "")} · ${String(data["typeId"] ?? "")}${sizeText}`;
    }
    case "delete_element": {
      const deleted = (data["deleted"] as Array<{ name?: string }> | undefined) ?? [];
      return deleted.length === 1 ? `Deleted ${deleted[0].name ?? "element"}` : `Deleted ${deleted.length} elements`;
    }
    case "duplicate_element":
      return `Created ${String(data["name"] ?? "copy")}`;
    case "rename_element":
      return `${String(data["previousName"] ?? "?")} → ${String(data["name"] ?? "?")}`;
    case "move_element":
      return `Moved to ${String(data["parentId"] ?? "").slice(0, 6)}…${num(data, "index") !== undefined ? ` @ ${num(data, "index")}` : ""}`;
    case "reorder_elements":
      return `${(data["order"] as string[] | undefined)?.length ?? 0} children reordered`;
    case "update_element_properties": {
      const keys = (data["updated"] as string[] | undefined) ?? [];
      return keys.length === 0 ? undefined : `Set ${keys.slice(0, 4).join(", ")}${keys.length > 4 ? ` +${keys.length - 4}` : ""}`;
    }
    case "update_multiple_elements": {
      const updated = (data["updated"] as unknown[] | undefined) ?? [];
      return `${updated.length} element${updated.length === 1 ? "" : "s"} updated`;
    }
    case "set_element_anchor":
    case "set_element_size":
    case "set_element_offset": {
      const updated = (data["updated"] as string[] | undefined) ?? [];
      return `Set ${updated.join(", ")}`;
    }
    case "select_elements": {
      const selection = (data["selection"] as string[] | undefined) ?? [];
      return selection.length === 0 ? "Selection cleared" : `${selection.length} selected`;
    }
    case "undo":
      return "Undone";
    case "redo":
      return "Redone";
    case "create_project":
      return `Created "${String(data["name"] ?? "")}"`;
    case "rename_project":
      return `Renamed to "${String(data["name"] ?? "")}"`;
    case "set_project_namespace":
      return `namespace = ${String(data["namespace"] ?? "")}`;
    case "get_project_state":
      return `${num(data, "elementCount") ?? 0} elements · ${String((data["meta"] as Record<string, unknown> | undefined)?.["name"] ?? "")}`;
    case "get_project_tree":
      return "Tree loaded";
    case "get_element_types":
      return Array.isArray(result.data) ? `${result.data.length} types` : undefined;
    case "get_element_schema":
      return `${Array.isArray(data["properties"]) ? (data["properties"] as unknown[]).length : 0} properties`;
    case "get_element_details":
      return `${str(data, "name")} · ${str(data, "typeId")}`;
    case "get_element_properties":
      return `${Object.keys((data["properties"] as Record<string, unknown> | undefined) ?? {}).length} properties`;
    case "get_selected_elements": {
      const selection = (data["selection"] as unknown[] | undefined) ?? [];
      return `${selection.length} selected`;
    }
    case "get_available_textures":
      return Array.isArray(result.data) ? `${result.data.length} textures` : undefined;
    case "get_available_bindings": {
      const bindings = (data["bindings"] as unknown[] | undefined) ?? [];
      return `${bindings.length} binding set${bindings.length === 1 ? "" : "s"}`;
    }
    case "export_json_ui":
      return `${String(data["text"] ?? "").length} chars JSON`;
    case "export_jfproject":
      return `${str(data, "filename")} · ${Math.round((num(data, "bytes") ?? 0) / 1024)} KB`;
    case "build_addon":
      return `${str(data, "filename")} · ${((data["files"] as unknown[] | undefined) ?? []).length} files`;
    case "get_app_capabilities":
      return "Capabilities loaded";
    case "list_project_templates":
      return `${((data["templates"] as unknown[] | undefined) ?? []).length} templates`;
    case "list_recent_projects":
      return `${((data["projects"] as unknown[] | undefined) ?? []).length} recent projects`;
    case "open_recent_project":
      return `Opened "${str(data, "name")}"`;
    case "save_project":
      return `Saved "${str(data, "name")}"`;
    case "close_project":
      return data["closed"] ? `Closed "${str(data, "name")}"` : "Nothing open";
    case "list_presets":
      return `${((data["presets"] as unknown[] | undefined) ?? []).length} presets`;
    case "apply_preset":
      return `Applied ${str(data, "presetLabel")} → ${str(data, "name")}`;
    case "get_element_bindings":
      return `${((data["bindings"] as unknown[] | undefined) ?? []).length} bindings`;
    case "set_element_bindings":
      return `${((data["bindings"] as unknown[] | undefined) ?? []).length} bindings set`;
    case "clear_element_bindings":
      return `Cleared ${num(data, "cleared") ?? 0} bindings`;
    case "assign_texture":
      return "Texture assigned";
    case "import_texture":
      return data["cancelled"] ? "Import cancelled" : `Imported ${str(data, "name")}`;
    case "remove_texture":
      return `Removed ${str(data, "name")}`;
    case "get_canvas_view":
      return `zoom ${num(data, "zoom") ?? 1}×`;
    case "set_canvas_view":
      return `zoom ${num(data, "zoom") ?? 1}× · grid ${data["showGrid"] ? "on" : "off"}`;
    case "align_elements":
      return `Aligned ${num(data, "aligned") ?? 0} (${str(data, "mode")})`;
    case "validate_project": {
      const issues = (data["issues"] as unknown[] | undefined) ?? [];
      return data["valid"] ? `Valid · ${num(data, "elementCount") ?? 0} elements` : `${issues.length} issue${issues.length === 1 ? "" : "s"}`;
    }
    case "export_project_to_file":
      return data["saved"] ? `Saved ${str(data, "filename")}` : "Save cancelled";
    case "import_json_ui":
      return data["imported"] ? `Imported ${str(data, "name")}` : "Import cancelled";
    case "import_jfproject":
      return data["imported"] ? `Opened ${str(data, "name")}` : "Import cancelled";
    case "list_worlds":
      return `${((data["worlds"] as unknown[] | undefined) ?? []).length} worlds`;
    case "install_addon_to_world":
      return `Installed into "${str(data, "world")}"`;
    case "notify_user":
      return data["delivered"] ? "Notification shown" : "Notification suppressed";
    default:
      return undefined;
  }
}

export { summarizeArguments } from "./AgentService";
