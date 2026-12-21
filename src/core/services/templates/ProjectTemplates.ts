/**
 * Shared project-template registry.
 *
 * One registry feeds both the human UI (welcome screen / new-project modal)
 * and the AI agent (`create_project` tool, `get_app_capabilities`,
 * `list_project_templates`), so the model can instantiate exactly the same
 * templates a user can pick - including the Scoreboard Sidebar and HUD
 * templates, which previously existed only in the welcome screen.
 */
import { ElementNode } from "../../element/ElementNode";
import { PropertyValue } from "../../property/base/PropertyType";
import { Container } from "../../di/Container";
import { ServiceRegistry } from "../../base/ServiceRegistry";
import { PresetService } from "../PresetService";

export type TemplateId =
  | "blank"
  | "server_form"
  | "dialog"
  | "list"
  | "scoreboard"
  | "stats_menu"
  | "hud";

export interface TemplateBuildResult {
  root: ElementNode;
}

/** Addon export target a template is naturally used with (hint for the agent). */
export type TemplateScreenTarget = "form" | "hud" | "scoreboard";

export interface TemplateInfo {
  id: TemplateId;
  title: string;
  description: string;
  /** Short badge shown on the welcome-screen card. */
  badge: string;
  /** Default project name when the user/agent does not supply one. */
  suggestedName: string;
  suggestedNamespace: string;
  /** Which addon export target fits this template, when obvious. */
  screenTarget?: TemplateScreenTarget;
  /** Builds a fresh root element tree for the template. */
  build(): ElementNode;
}

function make(typeId: string, name: string, props: Record<string, PropertyValue>): ElementNode {
  return new ElementNode(typeId, name, props);
}

function screenRoot(): ElementNode {
  return make("panel", "root", {
    size: [384, 216],
    offset: [0, 0],
    anchor_from: "center",
    anchor_to: "center"
  });
}

function presetChild(presetId: string): ElementNode | null {
  try {
    if (!ServiceRegistry.get().has(PresetService.NAME)) return null;
    const preset = Container.resolve<PresetService>(PresetService.NAME).get(presetId);
    return preset ? preset.factory() : null;
  } catch {
    return null;
  }
}

function blank(): ElementNode {
  return screenRoot();
}

function serverForm(): ElementNode {
  const root = screenRoot();

  const formRoot = make("panel", "long_form", {
    size: [180, 140],
    offset: [0, 0],
    anchor_from: "center",
    anchor_to: "center"
  });

  const background = make("image", "form_background", {
    size: [180, 140],
    offset: [0, 0],
    anchor_from: "center",
    anchor_to: "center",
    texture: "textures/ui/dialog_background_hollow",
    nineslice_size: [4, 4, 4, 4]
  });

  const title = make("label", "form_title", {
    size: [160, 14],
    offset: [0, 6],
    anchor_from: "top_middle",
    anchor_to: "top_middle",
    text: "Form Title",
    color: "#ffffff",
    text_alignment: "center",
    font_size: "large",
    shadow: true
  });

  const body = make("stack_panel", "form_body", {
    size: [160, 80],
    offset: [0, 26],
    anchor_from: "top_middle",
    anchor_to: "top_middle",
    orientation: "vertical"
  });

  const bodyText = make("label", "body_text", {
    size: [160, 24],
    offset: [0, 0],
    anchor_from: "top_left",
    anchor_to: "top_left",
    text: "Form body text. Replace me.",
    color: "#dddddd",
    text_alignment: "left",
    font_size: "normal"
  });

  const button = make("button", "form_button", {
    size: [140, 20],
    offset: [0, -10],
    anchor_from: "bottom_middle",
    anchor_to: "bottom_middle",
    default_control: "button.default",
    hover_control: "button.hover",
    pressed_control: "button.pressed",
    sound_name: "ui.click"
  });

  const buttonBg = make("image", "button_background", {
    size: [140, 20],
    offset: [0, 0],
    anchor_from: "center",
    anchor_to: "center",
    texture: "textures/ui/button_borderless_light",
    nineslice_size: [2, 2, 2, 2]
  });

  const buttonLabel = make("label", "button_text", {
    size: [140, 20],
    offset: [0, 0],
    anchor_from: "center",
    anchor_to: "center",
    text: "Click Me",
    color: "#ffffff",
    text_alignment: "center",
    font_size: "normal",
    shadow: true
  });

  button.addChild(buttonBg);
  button.addChild(buttonLabel);
  body.addChild(bodyText);
  formRoot.addChild(background);
  formRoot.addChild(title);
  formRoot.addChild(body);
  formRoot.addChild(button);
  root.addChild(formRoot);

  return root;
}

function dialog(): ElementNode {
  const root = screenRoot();
  const preset = presetChild("preset:dialog");
  if (preset) {
    root.addChild(preset);
  } else {
    // Fallback when the preset library is unavailable (tests, minimal boot).
    const panel = make("panel", "dialog_panel", {
      size: [180, 110],
      anchor_from: "center",
      anchor_to: "center"
    });
    panel.addChild(
      make("image", "dialog_bg", {
        size: [180, 110],
        texture: "textures/ui/dialog_background_opaque",
        nineslice_size: [8, 8, 8, 8]
      })
    );
    panel.addChild(
      make("label", "dialog_title", {
        text: "Title",
        size: [160, 14],
        offset: [0, 8],
        anchor_from: "top_middle",
        anchor_to: "top_middle",
        color: "#ffffff"
      })
    );
    root.addChild(panel);
  }
  return root;
}

function formList(): ElementNode {
  const root = screenRoot();
  const preset = presetChild("preset:form-list");
  if (preset) {
    root.addChild(preset);
  } else {
    const scrolling = make("scrolling_panel", "form_list", {
      size: [200, 160],
      anchor_from: "center",
      anchor_to: "center"
    });
    const stack = make("stack_panel", "form_buttons", {
      size: [180, 160],
      orientation: "vertical"
    });
    for (let i = 1; i <= 4; i++) {
      stack.addChild(
        make("button", `form_button_${i}`, {
          size: [180, 24],
          text: `Option ${i}`,
          text_alignment: "center"
        })
      );
    }
    scrolling.addChild(stack);
    root.addChild(scrolling);
  }
  return root;
}

function scoreboard(): ElementNode {
  const root = screenRoot();

  // The sidebar hangs on the right edge, a bit below the top - the same
  // corner the vanilla scoreboard uses.
  const sidebar = make("panel", "sidebar", {
    size: [96, 74],
    offset: [-4, 30],
    anchor_from: "top_right",
    anchor_to: "top_right"
  });

  sidebar.addChild(
    make("label", "sidebar_title", {
      size: [96, 12],
      offset: [0, 2],
      anchor_from: "top_middle",
      anchor_to: "top_middle",
      text: "MY SERVER",
      color: "#ffd166",
      text_alignment: "center",
      font_size: "large",
      shadow: true
    })
  );

  const lines = ["Rank: Member", "Coins: 0", "Kills: 0", "Wins: 0"];
  lines.forEach((text, index) => {
    sidebar.addChild(
      make("label", `sidebar_line_${index + 1}`, {
        size: [90, 10],
        offset: [4, 18 + index * 12],
        anchor_from: "top_left",
        anchor_to: "top_left",
        text,
        color: "#ffffff",
        text_alignment: "left",
        shadow: true
      })
    );
  });

  root.addChild(sidebar);
  return root;
}

function statsMenu(): ElementNode {
  const root = screenRoot();
  const panel = make("panel", "score_panel", {
    size: [200, 140],
    anchor_from: "center",
    anchor_to: "center"
  });
  panel.addChild(
    make("label", "score_title", {
      size: [180, 14],
      offset: [0, 8],
      anchor_from: "top_middle",
      anchor_to: "top_middle",
      text: "Stats",
      color: "#ffffff",
      text_alignment: "center",
      font_size: "large",
      shadow: true
    })
  );

  // The score placeholder is filled in by the generated script every time
  // the form opens, so the button doubles as a live readout.
  const buttons: Array<{ name: string; text: string; props: Record<string, PropertyValue> }> = [
    { name: "coins_readout", text: "Coins: {score:coins}", props: { action_type: "none" } },
    {
      name: "earn_button",
      text: "Earn 5 coins",
      props: {
        action_type: "scoreboard",
        scoreboard_objective: "coins",
        scoreboard_operation: "add",
        scoreboard_amount: 5
      }
    },
    {
      name: "spend_button",
      text: "Spend 5 coins",
      props: {
        action_type: "scoreboard",
        scoreboard_objective: "coins",
        scoreboard_operation: "remove",
        scoreboard_amount: 5
      }
    },
    {
      name: "reset_button",
      text: "Reset",
      props: { action_type: "scoreboard", scoreboard_objective: "coins", scoreboard_operation: "reset" }
    }
  ];

  buttons.forEach((button, index) => {
    panel.addChild(
      make("button", button.name, {
        size: [170, 22],
        offset: [0, 30 + index * 26],
        anchor_from: "top_middle",
        anchor_to: "top_middle",
        text: button.text,
        text_alignment: "center",
        ...(button.props as Record<string, PropertyValue>)
      })
    );
  });

  root.addChild(panel);
  return root;
}

function hud(): ElementNode {
  const root = screenRoot();
  const stats = make("stack_panel", "stat_stack", {
    size: [110, 40],
    offset: [6, 6],
    anchor_from: "top_left",
    anchor_to: "top_left",
    orientation: "vertical"
  });
  stats.addChild(
    make("label", "health_label", {
      size: [110, 10],
      text: "HP 20 / 20",
      color: "#ff5d5d",
      font_size: "large"
    })
  );
  stats.addChild(
    make("label", "hunger_label", {
      size: [110, 10],
      text: "Hunger 20",
      color: "#f7c45c",
      font_size: "large"
    })
  );
  const hotbar = make("stack_panel", "hotbar", {
    size: [182, 22],
    offset: [0, -6],
    anchor_from: "bottom_middle",
    anchor_to: "bottom_middle",
    orientation: "horizontal"
  });
  for (let i = 0; i < 9; i++) {
    hotbar.addChild(
      make("image", `slot_${i}`, {
        size: [20, 20],
        texture: "textures/ui/hotbar_slot"
      })
    );
  }
  root.addChild(stats);
  root.addChild(hotbar);
  return root;
}

const TEMPLATES: TemplateInfo[] = [
  {
    id: "blank",
    title: "Blank Form",
    description: "Empty 384×216 screen in JSON UI units. Build from scratch.",
    badge: "blank",
    suggestedName: "blank_form",
    suggestedNamespace: "custom_namespace",
    build: blank
  },
  {
    id: "server_form",
    title: "Server Form",
    description: "Dialog form scaffold routed through server_form.json with a title, body text and a button.",
    badge: "form",
    suggestedName: "server_form",
    suggestedNamespace: "custom_namespace",
    screenTarget: "form",
    build: serverForm
  },
  {
    id: "dialog",
    title: "Dialog Form",
    description: "Centered dialog panel with title label and nine-slice background.",
    badge: "dialog",
    suggestedName: "dialog_form",
    suggestedNamespace: "custom_namespace",
    screenTarget: "form",
    build: dialog
  },
  {
    id: "list",
    title: "Form Buttons List",
    description: "Scrolling stack panel with a collection of form buttons.",
    badge: "list",
    suggestedName: "form_list",
    suggestedNamespace: "custom_namespace",
    screenTarget: "form",
    build: formList
  },
  {
    id: "scoreboard",
    title: "Scoreboard Sidebar",
    description:
      "Top-right sidebar HUD, the Hive style. Restyles the vanilla sidebar; the script creates the objective and puts it on display. Use for score HUDs with rank/coins/kills lines.",
    badge: "sidebar",
    suggestedName: "scoreboard_sidebar",
    suggestedNamespace: "custom_namespace",
    screenTarget: "scoreboard",
    build: scoreboard
  },
  {
    id: "stats_menu",
    title: "Stats Menu",
    description: "Centered form with buttons that read and change a scoreboard objective when clicked.",
    badge: "score",
    suggestedName: "stats_menu",
    suggestedNamespace: "custom_namespace",
    screenTarget: "form",
    build: statsMenu
  },
  {
    id: "hud",
    title: "HUD Overlay",
    description: "Top-left stat panel + bottom hotbar slots. Good starting HUD modification.",
    badge: "hud",
    suggestedName: "hud_overlay",
    suggestedNamespace: "custom_namespace",
    screenTarget: "hud",
    build: hud
  }
];

/**
 * The single source of truth for project templates, shared by the UI and
 * the AI agent. Registering a template here makes it available everywhere.
 */
export class TemplateRegistry {
  private static readonly byId = new Map<string, TemplateInfo>(TEMPLATES.map(t => [t.id, t]));

  public static list(): TemplateInfo[] {
    return [...TEMPLATES];
  }

  public static ids(): TemplateId[] {
    return TEMPLATES.map(t => t.id);
  }

  public static has(id: string): boolean {
    return TemplateRegistry.byId.has(id);
  }

  public static get(id: string): TemplateInfo | undefined {
    return TemplateRegistry.byId.get(id);
  }

  public static require(id: string): TemplateInfo {
    const info = TemplateRegistry.byId.get(id);
    if (!info) {
      throw new Error(
        `Unknown template "${id}". Available templates: ${TemplateRegistry.ids().join(", ")}.`
      );
    }
    return info;
  }

  /** Compact metadata for the agent (never includes the built tree). */
  public static summaries(): Array<Record<string, unknown>> {
    return TEMPLATES.map(t => ({
      id: t.id,
      title: t.title,
      description: t.description,
      suggestedName: t.suggestedName,
      suggestedNamespace: t.suggestedNamespace,
      screenTarget: t.screenTarget ?? null
    }));
  }
}

/** Backwards-compatible facade used by ProjectService and older call sites. */
export class ProjectTemplates {
  public static build(id: TemplateId): TemplateBuildResult {
    const info = TemplateRegistry.get(id) ?? TemplateRegistry.require("blank");
    return { root: info.build() };
  }
}
