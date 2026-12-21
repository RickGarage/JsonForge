/**
 * Conversation sessions: usable with no project open (AI-first startup),
 * switching between conversations, message append/update semantics and the
 * bounded history (oldest non-active conversation is evicted past 12).
 */
import { describe, expect, it } from "vitest";
import { SessionStore } from "../SessionStore";

describe("SessionStore", () => {
  it("starts empty and creates activatable sessions without any project", () => {
    const store = new SessionStore();
    expect(store.list()).toEqual([]);
    expect(store.active()).toBeNull();

    const session = store.create();
    expect(session.title).toBe("New conversation");
    expect(session.messages).toEqual([]);
    expect(store.active()?.id).toBe(session.id);
  });

  it("switches the active conversation and preserves each one's messages", () => {
    const store = new SessionStore();
    const first = store.create("HUD help");
    store.appendMessage(first.id, { role: "user", content: "Make a score HUD" });
    store.appendMessage(first.id, { role: "assistant", content: "Building it…" });

    const second = store.create("Second chat");
    expect(store.active()?.id).toBe(second.id);
    store.appendMessage(second.id, { role: "user", content: "Different topic" });

    store.setActive(first.id);
    expect(store.active()?.id).toBe(first.id);
    expect(store.active()?.messages).toHaveLength(2);
    expect(store.get(second.id)?.messages[0].content).toBe("Different topic");
    expect(store.list().map(s => s.title)).toContain("HUD help");
  });

  it("updates the last assistant message in place (streaming)", () => {
    const store = new SessionStore();
    const session = store.create();
    store.appendMessage(session.id, { role: "user", content: "hi" });
    store.appendMessage(session.id, { role: "assistant", content: "" });
    store.updateLastAssistant(session.id, { content: "Hello" });
    store.updateLastAssistant(session.id, { content: "Hello there" });
    const messages = store.get(session.id)!.messages;
    expect(messages).toHaveLength(2);
    expect(messages[1].content).toBe("Hello there");
  });

  it("clears and deletes conversations", () => {
    const store = new SessionStore();
    const a = store.create("A");
    store.appendMessage(a.id, { role: "user", content: "x" });
    store.clearMessages(a.id);
    expect(store.get(a.id)?.messages).toEqual([]);

    const b = store.create("B");
    store.deleteSession(b.id);
    expect(store.get(b.id)).toBeNull();
    expect(store.active()?.id).toBe(a.id);
  });

  it("evicts the oldest non-active conversation past the 12-session cap", () => {
    const store = new SessionStore();
    const ids: string[] = [];
    for (let i = 0; i < 15; i++) {
      ids.push(store.create(`Chat ${i}`).id);
    }
    expect(store.list()).toHaveLength(12);
    // The newest (active) conversation always survives.
    expect(store.active()?.id).toBe(ids[14]);
    // 15 created, cap 12 -> the three oldest are gone, the rest survive.
    expect(store.get(ids[0])).toBeNull();
    expect(store.get(ids[2])).toBeNull();
    expect(store.get(ids[3])).not.toBeNull();
    expect(store.get(ids[14])).not.toBeNull();
  });
});
