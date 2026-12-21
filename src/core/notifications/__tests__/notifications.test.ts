// @vitest-environment jsdom
/**
 * NotificationService + native notifier behaviour: in-app center semantics
 * (unread badge, read/clear, timestamps), agent rate-limiting/de-duplication,
 * native mirroring with priority filtering, persistence across restarts, and
 * the renderer native-notifier bridges (Electron preload + Web fallback).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationService } from "../NotificationService";
import { createNativeNotifier } from "../nativeNotifier";
import { installCoreServices, notifications } from "../../ai/__tests__/testServices";

async function setup() {
  await installCoreServices(true);
  return notifications();
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe("NotificationService core", () => {
  beforeEach(async () => {
    const service = await setup();
    service.clear();
  });

  it("records notifications newest-first with unread counts", () => {
    const service = notifications();
    const first = service.notify({ category: "agent", title: "Task started", body: "Building HUD" })!;
    const second = service.notify({ category: "export", title: "Export done" })!;
    const list = service.list();
    expect(list.map(i => i.id)).toEqual([second.id, first.id]);
    expect(service.unreadCount()).toBe(2);
    expect(first.read).toBe(false);
    expect(typeof first.createdAt).toBe("number");
    expect(first.sessionId).toBeUndefined();
  });

  it("supports markRead, markAllRead and clear", () => {
    const service = notifications();
    const a = service.notify({ category: "agent", title: "One" })!;
    service.notify({ category: "agent", title: "Two" })!;
    service.markRead(a.id);
    expect(service.unreadCount()).toBe(1);
    expect(service.list().find(i => i.id === a.id)?.read).toBe(true);
    service.markAllRead();
    expect(service.unreadCount()).toBe(0);
    service.clear();
    expect(service.list()).toHaveLength(0);
  });

  it("marks errors and approvals important automatically", () => {
    const service = notifications();
    expect(service.notify({ category: "error", title: "Provider failed" })!.important).toBe(true);
    expect(service.notify({ category: "approval", title: "Delete?", sessionId: "s1" })!.important).toBe(true);
    expect(service.notify({ category: "agent", title: "Working" })!.important).toBe(false);
    expect(service.notify({ category: "agent", title: "Done", important: true })!.important).toBe(true);
    const approval = service.list().find(i => i.title === "Delete?")!;
    expect(approval.sessionId).toBe("s1");
  });

  it("ignores empty titles", () => {
    const service = notifications();
    expect(service.notify({ category: "agent", title: "   " })).toBeNull();
    expect(service.list()).toHaveLength(0);
  });

  it("persists across service restarts", async () => {
    const service = notifications();
    service.notify({ category: "export", title: "Persistent export", body: "saved" });
    await tick();
    await tick();

    const restarted = new NotificationService();
    await restarted.onEnable();
    const restored = restarted.list();
    expect(restored.some(i => i.title === "Persistent export" && i.body === "saved")).toBe(true);
    expect(restored[0].read).toBe(false);
  });
});

describe("agent-originated notifications", () => {
  beforeEach(async () => {
    const service = await setup();
    service.clear();
  });

  it("rate-limits a rapid burst of agent notifications", () => {
    const service = notifications();
    const first = service.notify({ category: "agent", title: "Step 1", fromAgent: true });
    const second = service.notify({ category: "agent", title: "Step 2", fromAgent: true });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(service.list()).toHaveLength(1);
  });

  it("de-duplicates identical agent notifications inside the window", () => {
    const service = notifications();
    const first = service.notify({ category: "agent", title: "Still working", fromAgent: true })!;
    const again = service.notify({ category: "agent", title: "Still working", fromAgent: true });
    expect(again?.id).toBe(first.id);
    expect(service.list()).toHaveLength(1);
  });

  it("non-agent notifications are never rate-limited", () => {
    const service = notifications();
    service.notify({ category: "system", title: "A" });
    service.notify({ category: "system", title: "B" });
    service.notify({ category: "system", title: "C" });
    expect(service.list()).toHaveLength(3);
  });
});

describe("native mirroring", () => {
  beforeEach(async () => {
    const service = await setup();
    service.clear();
    service.setPrefs({ nativeEnabled: true, priority: "all" });
  });

  afterEach(() => {
    notifications().setNativeNotifier(null);
  });

  it("mirrors every notification when priority is 'all'", () => {
    const service = notifications();
    const shown: Array<{ id: string; title: string }> = [];
    service.setNativeNotifier(payload => shown.push(payload));
    const item = service.notify({ category: "agent", title: "Hello native" })!;
    expect(shown).toHaveLength(1);
    expect(shown[0].id).toBe(item.id);
    expect(shown[0].title).toBe("Hello native");
  });

  it("priority 'important' only mirrors important items", () => {
    const service = notifications();
    service.setPrefs({ priority: "important" });
    const shown: string[] = [];
    service.setNativeNotifier(payload => shown.push(payload.title));
    service.notify({ category: "agent", title: "Routine progress" });
    service.notify({ category: "error", title: "Something broke" });
    expect(shown).toEqual(["Something broke"]);
  });

  it("nativeEnabled=false suppresses mirroring but keeps in-app items", () => {
    const service = notifications();
    service.setPrefs({ nativeEnabled: false });
    const shown: string[] = [];
    service.setNativeNotifier(payload => shown.push(payload.title));
    service.notify({ category: "error", title: "Still recorded" });
    expect(shown).toHaveLength(0);
    expect(service.list().some(i => i.title === "Still recorded")).toBe(true);
  });
});

describe("createNativeNotifier", () => {
  afterEach(() => {
    delete (window as unknown as { jsonforge?: unknown }).jsonforge;
    vi.restoreAllMocks();
  });

  it("uses the Electron preload bridge when present and routes clicks back", () => {
    const shown: Array<{ id: string; title: string }> = [];
    let clickHandler: ((id: string) => void) | null = null;
    (window as unknown as { jsonforge?: unknown }).jsonforge = {
      notify: {
        show: async (payload: { id: string; title: string }) => {
          shown.push(payload);
        },
        onClicked: (handler: (id: string) => void) => {
          clickHandler = handler;
          return () => undefined;
        }
      }
    };
    const clicks: string[] = [];
    const handle = createNativeNotifier(id => clicks.push(id));
    expect(handle).not.toBeNull();
    handle!.show({ id: "n1", title: "Built", important: true });
    expect(shown).toEqual([{ id: "n1", title: "Built", body: undefined }]);
    clickHandler!("n1");
    expect(clicks).toEqual(["n1"]);
    handle!.dispose();
  });

  it("falls back to the Web Notification API when permission is granted", () => {
    const instances: Array<{ title: string; onclick: (() => void) | null; closed: boolean }> = [];
    class FakeNotification {
      public onclick: (() => void) | null = null;
      public closed = false;
      public constructor(public title: string) {
        instances.push(this as unknown as (typeof instances)[number]);
      }
      public close(): void {
        this.closed = true;
      }
      public static readonly permission = "granted";
    }
    Object.defineProperty(window, "Notification", { value: FakeNotification, configurable: true });

    const clicks: string[] = [];
    const handle = createNativeNotifier(id => clicks.push(id));
    expect(handle).not.toBeNull();
    handle!.show({ id: "w1", title: "Web hello", important: false });
    expect(instances).toHaveLength(1);
    expect(instances[0].title).toBe("Web hello");
    instances[0].onclick?.();
    expect(clicks).toEqual(["w1"]);
    expect(instances[0].closed).toBe(true);
  });

  it("returns null when neither bridge exists", () => {
    Object.defineProperty(window, "Notification", { value: undefined, configurable: true });
    expect(createNativeNotifier(() => undefined)).toBeNull();
  });
});
