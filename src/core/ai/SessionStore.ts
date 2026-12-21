/**
 * Conversation sessions of the AI agent.
 *
 * A session is an ordered list of `AiMessage`s plus its metadata. Sessions are
 * kept in memory for the lifetime of the app; messages reference element ids
 * and tool results only - never API keys, which live in the credential bridge.
 */
import { nanoid } from "nanoid";
import { AiMessage, AiToolCall } from "./types";

export interface AgentSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: AiMessage[];
}

const MAX_SESSIONS = 12;

export class SessionStore {
  private sessions: AgentSession[] = [];
  private activeId: string | null = null;

  public list(): AgentSession[] {
    return [...this.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public active(): AgentSession | null {
    if (!this.sessions.length) return null;
    if (this.activeId) {
      const found = this.sessions.find(session => session.id === this.activeId);
      if (found) return found;
    }
    const newest = this.list()[0];
    this.activeId = newest?.id ?? null;
    return newest ?? null;
  }

  public setActive(id: string | null): AgentSession | null {
    if (id && this.sessions.some(session => session.id === id)) {
      this.activeId = id;
      return this.active();
    }
    this.activeId = null;
    return this.active();
  }

  public create(title = "New conversation"): AgentSession {
    const session: AgentSession = {
      id: nanoid(10),
      title,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: []
    };
    this.sessions.unshift(session);
    if (this.sessions.length > MAX_SESSIONS) {
      // Drop the oldest conversation that is not the active one.
      const sorted = this.list();
      for (let i = sorted.length - 1; i >= 0; i--) {
        if (sorted[i].id !== session.id) {
          this.sessions = this.sessions.filter(s => s.id !== sorted[i].id);
          break;
        }
      }
    }
    this.activeId = session.id;
    return session;
  }

  public appendMessage(sessionId: string, message: AiMessage): void {
    const session = this.sessions.find(s => s.id === sessionId);
    if (!session) return;
    session.messages.push(message);
    session.updatedAt = Date.now();
    if (session.messages.length === 1 && message.role === "user" && session.title === "New conversation") {
      const text = typeof message.content === "string" ? message.content.trim() : "";
      if (text) session.title = text.length > 48 ? text.slice(0, 48).trimEnd() + "…" : text;
    }
  }

  /** Replaces the last assistant message's content (for streaming updates). */
  public updateLastAssistant(sessionId: string, patch: { content?: string | null; toolCalls?: AiToolCall[] }): void {
    const session = this.sessions.find(s => s.id === sessionId);
    if (!session) return;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const message = session.messages[i];
      if (message.role === "assistant") {
        session.messages[i] = { ...message, ...patch };
        session.updatedAt = Date.now();
        return;
      }
    }
  }

  public removeLastMessage(sessionId: string): AiMessage | null {
    const session = this.sessions.find(s => s.id === sessionId);
    if (!session || session.messages.length === 0) return null;
    const removed = session.messages.pop() ?? null;
    session.updatedAt = Date.now();
    return removed;
  }

  public clearMessages(sessionId: string): void {
    const session = this.sessions.find(s => s.id === sessionId);
    if (!session) return;
    session.messages = [];
    session.updatedAt = Date.now();
  }

  public deleteSession(sessionId: string): void {
    this.sessions = this.sessions.filter(s => s.id !== sessionId);
    if (this.activeId === sessionId) this.activeId = null;
  }

  public get(sessionId: string): AgentSession | null {
    return this.sessions.find(s => s.id === sessionId) ?? null;
  }
}
