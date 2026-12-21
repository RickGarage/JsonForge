// @vitest-environment jsdom
/**
 * AI-first startup screen: with no project open the app lands on the Agent
 * Workspace - hero prompt, working conversation area, provider/settings
 * access and one-click project creation from the shared template registry.
 * Creating a project from here must produce a real project (the shell then
 * switches to the editor; that transition is covered by uiStore tests).
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentWorkspace } from "../workspace/AgentWorkspace";
import { AgentChat } from "../agent/AgentChat";
import { coreServices, installCoreServices } from "../../core/ai/__tests__/testServices";
import { useUiStore } from "../../state/uiStore";

beforeAll(async () => {
  await installCoreServices(true);
});

afterEach(() => {
  cleanup();
  useUiStore.setState({ view: "workspace" });
});

describe("AgentWorkspace (startup, no project)", () => {
  it("shows the hero prompt and chat-first empty state", () => {
    coreServices().project.close();
    render(<AgentWorkspace hasProject={false} onOpenSettings={() => undefined} />);
    expect(screen.getByText("What are we building today?")).toBeTruthy();
    expect(screen.getAllByText("New conversation").length).toBeGreaterThan(0);
  });

  it("lists every shared template for one-click project creation", () => {
    coreServices().project.close();
    render(<AgentWorkspace hasProject={false} onOpenSettings={() => undefined} />);
    for (const title of ["Blank Form", "Server Form", "Dialog Form", "Scoreboard Sidebar", "HUD Overlay"]) {
      expect(screen.getByText(title)).toBeTruthy();
    }
  });

  it("creates a real scoreboard project from the template row", () => {
    const { project } = coreServices();
    project.close();
    render(<AgentWorkspace hasProject={false} onOpenSettings={() => undefined} />);
    fireEvent.click(screen.getByText("Scoreboard Sidebar"));
    expect(project.hasProject()).toBe(true);
    expect(project.getMeta().name).toBe("scoreboard_sidebar");
    const sidebar = project.getRoot().children.find(child => child.name === "sidebar");
    expect(sidebar).toBeDefined();
    project.close();
  });

  it("opens AI settings from the workspace header", () => {
    coreServices().project.close();
    const onOpenSettings = vi.fn();
    render(<AgentWorkspace hasProject={false} onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByTitle(/AI settings|Settings/i));
    expect(onOpenSettings).toHaveBeenCalled();
  });
});

describe("AgentChat variants", () => {
  it("renders the docked variant without the workspace hero", () => {
    render(<AgentChat variant="dock" onOpenSettings={() => undefined} />);
    expect(screen.queryByText("What are we building today?")).toBeNull();
  });

  it("renders the workspace variant with the hero prompt", () => {
    render(<AgentChat variant="workspace" onOpenSettings={() => undefined} />);
    expect(screen.getByText("What are we building today?")).toBeTruthy();
  });
});
