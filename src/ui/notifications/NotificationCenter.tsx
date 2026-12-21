/**
 * Notification bell + center panel.
 *
 * Shows the unread badge, the notification history (newest first, with
 * category color dots and relative timestamps), and the delivery
 * preferences (native desktop notifications on/off, priority filter).
 * Clicking an item marks it read and opens its conversation.
 */
import { useEffect, useRef } from "react";
import { Bell, CheckCheck, Trash2 } from "lucide-react";
import { useNotificationStore } from "../../state/notificationStore";
import { AppNotification } from "../../core/notifications/NotificationService";

function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 10) return "now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

function NotificationRow({ item }: { item: AppNotification }) {
  const openNotification = useNotificationStore(s => s.openNotification);
  return (
    <button
      type="button"
      className={"jf-notif__item" + (item.read ? "" : " jf-notif__item--unread")}
      onClick={() => openNotification(item.id)}
      title={new Date(item.createdAt).toLocaleString()}
    >
      <span className={"jf-notif__dot jf-notif__dot--" + item.category} aria-hidden="true" />
      <span className="jf-notif__body">
        <span className="jf-notif__title">{item.title}</span>
        {item.body && <span className="jf-notif__text">{item.body}</span>}
        <span className="jf-notif__time">{relativeTime(item.createdAt)}</span>
      </span>
      {!item.read && <span className="jf-notif__unread-dot" aria-label="Unread" />}
    </button>
  );
}

export function NotificationCenter() {
  const items = useNotificationStore(s => s.items);
  const unread = useNotificationStore(s => s.unread);
  const prefs = useNotificationStore(s => s.prefs);
  const panelOpen = useNotificationStore(s => s.panelOpen);
  const init = useNotificationStore(s => s.init);
  const togglePanel = useNotificationStore(s => s.togglePanel);
  const setPanelOpen = useNotificationStore(s => s.setPanelOpen);
  const markAllRead = useNotificationStore(s => s.markAllRead);
  const clearAll = useNotificationStore(s => s.clearAll);
  const setPrefs = useNotificationStore(s => s.setPrefs);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    init();
  }, [init]);

  useEffect(() => {
    if (!panelOpen) return;
    const close = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) setPanelOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [panelOpen, setPanelOpen]);

  return (
    <div className="jf-notif" ref={wrapperRef}>
      <button
        type="button"
        className={"jf-icon-btn jf-notif__bell" + (panelOpen ? " jf-notif__bell--open" : "")}
        title={unread > 0 ? `${unread} unread notification${unread === 1 ? "" : "s"}` : "Notifications"}
        aria-label="Notifications"
        onClick={togglePanel}
      >
        <Bell size={15} strokeWidth={2} />
        {unread > 0 && <span className="jf-notif__badge">{unread > 99 ? "99+" : unread}</span>}
      </button>

      {panelOpen && (
        <div className="jf-notif__panel" role="dialog" aria-label="Notifications">
          <div className="jf-notif__head">
            <span className="jf-notif__head-title">Notifications</span>
            <span className="jf-notif__head-actions">
              <button type="button" className="jf-icon-btn" title="Mark all read" onClick={markAllRead} disabled={unread === 0}>
                <CheckCheck size={13} strokeWidth={2} />
              </button>
              <button type="button" className="jf-icon-btn" title="Clear all" onClick={clearAll} disabled={items.length === 0}>
                <Trash2 size={13} strokeWidth={2} />
              </button>
            </span>
          </div>

          <div className="jf-notif__list">
            {items.length === 0 ? (
              <div className="jf-notif__empty">
                No notifications yet. Agent task progress, approvals, exports and problems will show up here.
              </div>
            ) : (
              items.map(item => <NotificationRow key={item.id} item={item} />)
            )}
          </div>

          <div className="jf-notif__prefs">
            <label className="jf-notif__pref">
              <input
                type="checkbox"
                checked={prefs.nativeEnabled}
                onChange={e => setPrefs({ nativeEnabled: e.target.checked })}
              />
              <span>Desktop notifications</span>
            </label>
            <label className="jf-notif__pref">
              <span>Show</span>
              <select
                value={prefs.priority}
                onChange={e => setPrefs({ priority: e.target.value as "all" | "important" })}
                aria-label="Notification priority"
              >
                <option value="all">All notifications</option>
                <option value="important">Important only</option>
              </select>
            </label>
          </div>
        </div>
      )}
    </div>
  );
}
