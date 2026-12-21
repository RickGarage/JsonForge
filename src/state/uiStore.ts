/**
 * Top-level shell view: the AI-first workspace or the classic editor.
 *
 * The app starts in the workspace (chat first, no project required). Opening
 * or creating a project switches to the editor automatically; the user can
 * switch back at any time - the conversation lives in `agentStore` and is
 * never tied to which view is on screen.
 */
import { create } from "zustand";

export type AppView = "workspace" | "editor";

interface UiState {
  view: AppView;
  setView(view: AppView): void;
  /** Show the editor (no-op effect when no project can be shown yet). */
  showEditor(): void;
  showWorkspace(): void;
}

export const useUiStore = create<UiState>((set) => ({
  view: "workspace",
  setView: view => set({ view }),
  showEditor: () => set({ view: "editor" }),
  showWorkspace: () => set({ view: "workspace" })
}));
