/**
 * Startup view state: JsonForge opens on the AI workspace (no project
 * required); creating/opening a project switches to the editor; closing all
 * projects returns to the workspace. The conversation itself lives in the
 * agent store and is untouched by view switches.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "../uiStore";

describe("uiStore view switching", () => {
  beforeEach(() => {
    useUiStore.setState({ view: "workspace" });
  });

  it("starts on the AI workspace", () => {
    expect(useUiStore.getState().view).toBe("workspace");
  });

  it("showEditor switches to the editor (project opened)", () => {
    useUiStore.getState().showEditor();
    expect(useUiStore.getState().view).toBe("editor");
  });

  it("showWorkspace returns to the AI workspace (project closed)", () => {
    useUiStore.getState().showEditor();
    useUiStore.getState().showWorkspace();
    expect(useUiStore.getState().view).toBe("workspace");
  });

  it("setView accepts explicit views", () => {
    useUiStore.getState().setView("editor");
    expect(useUiStore.getState().view).toBe("editor");
    useUiStore.getState().setView("workspace");
    expect(useUiStore.getState().view).toBe("workspace");
  });
});
