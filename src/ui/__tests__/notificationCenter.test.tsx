// @vitest-environment jsdom
/**
 * Notification center UI: bell with unread badge, dropdown history with
 * timestamps, mark-all-read/clear, and click-to-open routing a notification
 * to its conversation + the AI workspace view.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { NotificationCenter } from "../notifications/NotificationCenter";
import { notifications, installCoreServices } from "../../core/ai/__tests__/testServices";
import { notifyApp, useNotificationStore } from "../../state/notificationStore";
import { useUiStore } from "../../state/uiStore";

beforeAll(async () => {
  await installCoreServices(true);
  useNotificationStore.getState().init();
});

afterEach(() => {
  cleanup();
  notifications().clear();
  useNotificationStore.setState({ panelOpen: false });
  useUiStore.setState({ view: "workspace" });
});

describe("NotificationCenter", () => {
  it("shows an unread badge and lists history when opened", () => {
    notifyApp({ category: "export", title: "Export finished", body: "PrimeScoreHUD.mcaddon" });
    notifyApp({ category: "agent", title: "Task completed" });

    render(<NotificationCenter />);
    const bell = screen.getByLabelText("Notifications");
    expect(bell.textContent).toContain("2");

    fireEvent.click(bell);
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeTruthy();
    expect(screen.getByText("Export finished")).toBeTruthy();
    expect(screen.getByText("Task completed")).toBeTruthy();
    expect(screen.getByText("PrimeScoreHUD.mcaddon")).toBeTruthy();
  });

  it("mark all read clears the badge but keeps the history", () => {
    notifyApp({ category: "agent", title: "Progress update" });
    render(<NotificationCenter />);
    const bell = screen.getByLabelText("Notifications");
    expect(bell.textContent).toContain("1");
    fireEvent.click(bell);
    fireEvent.click(screen.getByTitle("Mark all read"));
    expect(notifications().unreadCount()).toBe(0);
    expect(screen.getByText("Progress update")).toBeTruthy();
    expect(bell.textContent).not.toContain("1");
  });

  it("clear all empties the history", () => {
    notifyApp({ category: "system", title: "To be cleared" });
    render(<NotificationCenter />);
    fireEvent.click(screen.getByLabelText("Notifications"));
    fireEvent.click(screen.getByTitle("Clear all"));
    expect(notifications().list()).toHaveLength(0);
    expect(screen.queryByText("To be cleared")).toBeNull();
  });

  it("clicking a notification marks it read and opens the workspace", () => {
    const item = notifyApp({ category: "agent", title: "Approval needed", sessionId: "sess-42" })!;
    useUiStore.setState({ view: "editor" });
    render(<NotificationCenter />);
    fireEvent.click(screen.getByLabelText("Notifications"));
    fireEvent.click(screen.getByText("Approval needed"));
    expect(notifications().list().find(i => i.id === item.id)?.read).toBe(true);
    expect(useUiStore.getState().view).toBe("workspace");
  });

  it("renders a clean bell with no badge when untouched", () => {
    render(<NotificationCenter />);
    const bell = screen.getByLabelText("Notifications");
    expect(bell.textContent?.trim()).toBe("");
  });
});
