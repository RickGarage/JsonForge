/**
 * Zustand mirror of `NotificationService` for the React shell.
 *
 * Subscribes to the service bus, wires the platform native notifier
 * (clicking a native notification brings the app forward - handled in the
 * main process - and routes here to open the conversation), and exposes
 * the bell/panel actions.
 */
import { create } from "zustand";
import { Container } from "../core/di/Container";
import { ServiceRegistry } from "../core/base/ServiceRegistry";
import {
  AppNotification,
  NotificationPrefs,
  NotificationService
} from "../core/notifications/NotificationService";
import { createNativeNotifier, NativeNotifierHandle } from "../core/notifications/nativeNotifier";
import { useUiStore } from "./uiStore";

interface NotificationUiState {
  initialized: boolean;
  items: AppNotification[];
  unread: number;
  prefs: NotificationPrefs;
  panelOpen: boolean;

  init(): void;
  togglePanel(): void;
  setPanelOpen(open: boolean): void;
  markRead(id: string): void;
  markAllRead(): void;
  clearAll(): void;
  setPrefs(patch: Partial<NotificationPrefs>): void;
  /** Opens the conversation attached to a notification (if any) and switches to the workspace. */
  openNotification(id: string): void;
}

function service(): NotificationService | null {
  try {
    if (!ServiceRegistry.get().has(NotificationService.NAME)) return null;
    return Container.resolve<NotificationService>(NotificationService.NAME);
  } catch {
    return null;
  }
}

let wired = false;
let nativeHandle: NativeNotifierHandle | null = null;

export const useNotificationStore = create<NotificationUiState>((set, get) => {
  const syncFromService = () => {
    const svc = service();
    if (!svc) return;
    set({ items: svc.list(), unread: svc.unreadCount(), prefs: svc.getPrefs() });
  };

  return {
    initialized: false,
    items: [],
    unread: 0,
    prefs: { nativeEnabled: true, priority: "all" },
    panelOpen: false,

    init: () => {
      if (wired) return;
      const svc = service();
      if (!svc) return;
      wired = true;

      svc.bus.on("notification:added", syncFromService);
      svc.bus.on("notification:changed", syncFromService);
      svc.bus.on("notification:prefs", syncFromService);

      nativeHandle = createNativeNotifier(id => get().openNotification(id));
      if (nativeHandle) svc.setNativeNotifier(nativeHandle.show);

      set({ initialized: true });
      syncFromService();
    },

    togglePanel: () => set(state => ({ panelOpen: !state.panelOpen })),
    setPanelOpen: open => set({ panelOpen: open }),

    markRead: id => {
      service()?.markRead(id);
    },
    markAllRead: () => {
      service()?.markAllRead();
    },
    clearAll: () => {
      service()?.clear();
    },
    setPrefs: patch => {
      service()?.setPrefs(patch);
    },

    openNotification: id => {
      const svc = service();
      svc?.markRead(id);
      const item = get().items.find(entry => entry.id === id) ?? svc?.list().find(entry => entry.id === id);
      set({ panelOpen: false });
      if (item?.sessionId) {
        // Lazy import keeps the module graph one-directional at runtime:
        // agentStore imports the notification service, not this store.
        void import("./agentStore").then(({ useAgentStore }) => {
          useAgentStore.getState().selectConversation(item.sessionId!);
        });
      }
      useUiStore.getState().showWorkspace();
    }
  };
});

/** Records a notification through the service when it is registered. */
export function notifyApp(input: Parameters<NotificationService["notify"]>[0]): AppNotification | null {
  return service()?.notify(input) ?? null;
}
