/**
 * In-app notification center of JsonForge.
 *
 * Notifications are created by the app itself (agent task lifecycle, export
 * results, provider problems, approval requests) and optionally mirrored to
 * native desktop notifications through an injected notifier (Electron's
 * `Notification` in the desktop build; inert on the web). Items persist
 * through `PersistenceService` settings when available, newest first, capped
 * so the list cannot grow without bound. Agent-originated notifications are
 * rate-limited and de-duplicated so a busy tool loop cannot spam the user.
 */
import { nanoid } from "nanoid";
import { Service, ServicePriority } from "../base/Service";
import { EventBus } from "../event/EventBus";
import { Container } from "../di/Container";
import { ServiceRegistry } from "../base/ServiceRegistry";
import { PersistenceService } from "../services/PersistenceService";

export type NotificationCategory = "agent" | "approval" | "export" | "provider" | "system" | "error";

export interface AppNotification {
  id: string;
  category: NotificationCategory;
  title: string;
  body?: string;
  createdAt: number;
  read: boolean;
  /** Marks notifications that break through the "important only" priority. */
  important: boolean;
  /** Conversation to open when the notification is activated. */
  sessionId?: string;
}

export interface NotificationPrefs {
  /** Mirror notifications to native desktop notifications. */
  nativeEnabled: boolean;
  /** "all" mirrors everything; "important" only important/error items. */
  priority: "all" | "important";
}

export interface NotifyInput {
  category: NotificationCategory;
  title: string;
  body?: string;
  sessionId?: string;
  important?: boolean;
  /** Agent-originated notifications are rate-limited and de-duplicated. */
  fromAgent?: boolean;
}

export interface NativeNotificationPayload {
  id: string;
  title: string;
  body?: string;
  important: boolean;
}

export type NativeNotifier = (payload: NativeNotificationPayload) => void;

const SETTINGS_KEY = "jsonforge.notifications.v1";
const PREFS_KEY = "jsonforge.notifications.prefs.v1";
const MAX_ITEMS = 100;
/** Minimum spacing between two agent-originated notifications. */
const AGENT_NOTIFY_INTERVAL_MS = 1500;
/** Identical agent notifications inside this window collapse into one. */
const AGENT_DEDUPE_WINDOW_MS = 10_000;

function loadPrefs(): NotificationPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<NotificationPrefs>;
      return {
        nativeEnabled: parsed.nativeEnabled !== false,
        priority: parsed.priority === "important" ? "important" : "all"
      };
    }
  } catch {
    /* storage unavailable */
  }
  return { nativeEnabled: true, priority: "all" };
}

export class NotificationService extends Service {
  public static readonly NAME = "NotificationService";
  public readonly bus = new EventBus();

  private items: AppNotification[] = [];
  private prefs: NotificationPrefs = loadPrefs();
  private nativeNotifier: NativeNotifier | null = null;
  private lastAgentAt = 0;
  private lastAgentKey = "";
  private lastAgentNotificationId: string | null = null;

  public getName(): string {
    return NotificationService.NAME;
  }

  public getPriority(): ServicePriority {
    return ServicePriority.EXPORT;
  }

  public async onEnable(): Promise<void> {
    await super.onEnable();
    await this.loadPersisted();
  }

  /** Wires the platform native notifier (Electron / Web Notifications). */
  public setNativeNotifier(notifier: NativeNotifier | null): void {
    this.nativeNotifier = notifier;
  }

  public getPrefs(): NotificationPrefs {
    return { ...this.prefs };
  }

  public setPrefs(patch: Partial<NotificationPrefs>): void {
    this.prefs = { ...this.prefs, ...patch };
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
    } catch {
      /* storage unavailable - prefs still apply for this session */
    }
    this.bus.emit("notification:prefs", this.getPrefs());
  }

  /**
   * Records a notification. Returns the stored item, or null when an
   * agent-originated duplicate was rate-limited away.
   */
  public notify(input: NotifyInput): AppNotification | null {
    const title = input.title.trim();
    if (!title) return null;
    const now = Date.now();
    const key = `${input.category}|${title}|${input.body ?? ""}`;

    if (input.fromAgent) {
      const changed = now - this.lastAgentAt >= AGENT_NOTIFY_INTERVAL_MS;
      const duplicate =
        key === this.lastAgentKey &&
        this.lastAgentNotificationId !== null &&
        now - this.lastAgentAt < AGENT_DEDUPE_WINDOW_MS;
      if (duplicate) return this.items.find(item => item.id === this.lastAgentNotificationId) ?? null;
      if (!changed && this.lastAgentAt !== 0) return null;
    }

    const notification: AppNotification = {
      id: nanoid(10),
      category: input.category,
      title,
      body: input.body?.trim() || undefined,
      createdAt: now,
      read: false,
      important: Boolean(input.important) || input.category === "error" || input.category === "approval",
      sessionId: input.sessionId
    };
    this.items = [notification, ...this.items];
    if (this.items.length > MAX_ITEMS) {
      // Drop the oldest read items first, then anything oldest.
      const readOldest = [...this.items].reverse().find(item => item.read);
      this.items = this.items.filter(item => item.id !== readOldest?.id);
      this.items = this.items.slice(0, MAX_ITEMS);
    }
    if (input.fromAgent) {
      this.lastAgentAt = now;
      this.lastAgentKey = key;
      this.lastAgentNotificationId = notification.id;
    }

    this.bus.emit("notification:added", notification);
    this.mirrorToNative(notification);
    void this.persist();
    return notification;
  }

  public list(): AppNotification[] {
    return this.items.map(item => ({ ...item }));
  }

  public unreadCount(): number {
    return this.items.reduce((count, item) => count + (item.read ? 0 : 1), 0);
  }

  public markRead(id: string): void {
    const item = this.items.find(entry => entry.id === id);
    if (!item || item.read) return;
    item.read = true;
    this.bus.emit("notification:changed", this.list());
    void this.persist();
  }

  public markAllRead(): void {
    if (this.items.every(item => item.read)) return;
    for (const item of this.items) item.read = true;
    this.bus.emit("notification:changed", this.list());
    void this.persist();
  }

  public clear(): void {
    if (this.items.length === 0) return;
    this.items = [];
    this.bus.emit("notification:changed", this.list());
    void this.persist();
  }

  private mirrorToNative(item: AppNotification): void {
    if (!this.prefs.nativeEnabled || !this.nativeNotifier) return;
    if (this.prefs.priority === "important" && !item.important) return;
    try {
      this.nativeNotifier({ id: item.id, title: item.title, body: item.body, important: item.important });
    } catch {
      /* native delivery is best-effort; the in-app center still works */
    }
  }

  private persistence(): PersistenceService | null {
    try {
      if (!ServiceRegistry.get().has(PersistenceService.NAME)) return null;
      return Container.resolve<PersistenceService>(PersistenceService.NAME);
    } catch {
      return null;
    }
  }

  private async loadPersisted(): Promise<void> {
    const persistence = this.persistence();
    if (!persistence) return;
    try {
      const saved = await persistence.getSetting<AppNotification[]>(SETTINGS_KEY);
      if (Array.isArray(saved)) {
        this.items = saved
          .filter(item => item && typeof item.id === "string" && typeof item.title === "string")
          .slice(0, MAX_ITEMS);
        this.bus.emit("notification:changed", this.list());
      }
    } catch {
      /* corrupt or unavailable storage - start empty */
    }
  }

  private async persist(): Promise<void> {
    const persistence = this.persistence();
    if (!persistence) return;
    try {
      await persistence.putSetting(SETTINGS_KEY, this.items);
    } catch {
      /* storage unavailable - notifications stay in memory */
    }
  }
}
