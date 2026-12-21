/**
 * Renderer-side native notification delivery.
 *
 * Electron: the preload exposes `jsonforge.notify`, which forwards to the
 * main process where a real `Notification` is shown (Linux: libnotify via
 * the desktop notification daemon, e.g. XFCE's xfce4-notifyd on Linux Mint;
 * Windows/macOS native banners). Clicking the native notification focuses
 * the app in the main process and reports the click back here.
 *
 * Web: uses the standard `Notification` API when permission was granted;
 * otherwise the notifier is inert and the in-app center is the only surface.
 */
import type { NativeNotifier, NativeNotificationPayload } from "./NotificationService";

interface ElectronNotifyApi {
  show(payload: { id: string; title: string; body?: string }): Promise<void>;
  onClicked(handler: (id: string) => void): () => void;
}

export interface NativeNotifierHandle {
  show: NativeNotifier;
  dispose(): void;
}

function electronNotifyApi(): ElectronNotifyApi | null {
  if (typeof window === "undefined") return null;
  const api = (window as unknown as { jsonforge?: { notify?: ElectronNotifyApi } }).jsonforge?.notify;
  return api ?? null;
}

export function createNativeNotifier(onClicked: (id: string) => void): NativeNotifierHandle | null {
  const electronApi = electronNotifyApi();
  if (electronApi) {
    const offClicked = electronApi.onClicked(id => onClicked(id));
    return {
      show: (payload: NativeNotificationPayload) => {
        void electronApi.show({ id: payload.id, title: payload.title, body: payload.body });
      },
      dispose: () => offClicked()
    };
  }

  if (typeof window !== "undefined" && "Notification" in window) {
    const api = window.Notification;
    if (api && api.permission === "granted") {
      return {
        show: (payload: NativeNotificationPayload) => {
          try {
            const notification = new api(payload.title, { body: payload.body });
            notification.onclick = () => {
              onClicked(payload.id);
              notification.close();
            };
          } catch {
            /* best-effort */
          }
        },
        dispose: () => undefined
      };
    }
  }
  return null;
}
