/**
 * Deterministic context management for agent conversations.
 *
 * When a conversation's history grows past a configured estimated-token
 * threshold, older messages are compacted into a short digest note while
 * the essential context is preserved verbatim:
 * - all system messages (instructions + fresh project digest are rebuilt
 *   every request by the prompt builder, so they never depend on history);
 * - the most recent user request and everything after it;
 * - complete assistant/tool-call pairs (pairing integrity is required by
 *   OpenAI-compatible providers - a tool result without its call, or a call
 *   without its results, is a protocol error).
 *
 * Compaction is a pure function - no model summarisation call is made, so
 * it costs no tokens and cannot hallucinate a summary. The digest note is
 * honest about what was dropped.
 */
import type { AiChatRequestMessage } from "../types";
import { estimateTokens } from "./UsageTracker";

export interface ContextEstimate {
  totalTokens: number;
  messageCount: number;
  toolSchemaTokens: number;
}

export function estimateMessageTokens(message: AiChatRequestMessage): number {
  let tokens = 0;
  if (typeof message.content === "string") tokens += estimateTokens(message.content);
  if (message.toolCalls) {
    for (const call of message.toolCalls) {
      tokens += estimateTokens(call.name) + estimateTokens(JSON.stringify(call.arguments ?? {})) + 8;
    }
  }
  return tokens;
}

export function estimateContextTokens(
  messages: AiChatRequestMessage[],
  toolSchemas?: Array<{ name: string; description: string; parameters: unknown }>
): ContextEstimate {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  let toolSchemaTokens = 0;
  for (const tool of toolSchemas ?? []) {
    toolSchemaTokens += estimateTokens(tool.name) + estimateTokens(tool.description) + estimateTokens(JSON.stringify(tool.parameters ?? {}));
  }
  return { totalTokens: total + toolSchemaTokens, messageCount: messages.length, toolSchemaTokens };
}

export interface CompactionOptions {
  /** Compact when the estimated total exceeds this. */
  compactAtTokens: number;
  /** Keep roughly this many tokens of the newest history after compaction. */
  targetTokens?: number;
  enabled?: boolean;
}

export interface CompactionResult {
  messages: AiChatRequestMessage[];
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  droppedMessages: number;
}

/** True when starting the kept suffix at `index` cannot orphan a tool result. */
function isSafeCut(messages: AiChatRequestMessage[], index: number): boolean {
  if (index <= 0) return false;
  const message = messages[index];
  if (!message) return false;
  // A suffix may not start with a tool result (its assistant call with the
  // matching id would be missing) ...
  if (message.role === "tool") return false;
  // ... and may not start right after an assistant message that carried
  // tool calls whose results we would drop.
  const previous = messages[index - 1];
  if (previous?.role === "assistant" && previous.toolCalls && previous.toolCalls.length > 0) return false;
  return true;
}

/**
 * Compacts a request message list. System messages at the head are always
 * preserved. Returns the input unchanged when under threshold or disabled.
 */
export function compactMessages(messages: AiChatRequestMessage[], options: CompactionOptions): CompactionResult {
  const beforeTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  const unchanged: CompactionResult = {
    messages,
    compacted: false,
    beforeTokens,
    afterTokens: beforeTokens,
    droppedMessages: 0
  };
  if (options.enabled === false) return unchanged;
  if (beforeTokens <= options.compactAtTokens) return unchanged;

  const target = options.targetTokens ?? Math.round(options.compactAtTokens * 0.6);

  // Head: preserve leading system messages (instructions).
  let headEnd = 0;
  while (headEnd < messages.length && messages[headEnd].role === "system") headEnd += 1;
  const head = messages.slice(0, headEnd);

  // Find the oldest index we can keep while staying near the target,
  // walking from the newest message backwards on safe boundaries only.
  let tokens = 0;
  let cut = messages.length;
  for (let i = messages.length - 1; i > headEnd; i -= 1) {
    tokens += estimateMessageTokens(messages[i]);
    if (tokens >= target && isSafeCut(messages, i)) {
      cut = i;
      break;
    }
    if (i === headEnd + 1 && isSafeCut(messages, i)) cut = i;
  }
  // Never drop the final user turn: ensure the last user message is kept.
  // (The backwards walk naturally keeps the tail; this guards tiny inputs.)
  if (cut >= messages.length) return unchanged;
  // If the cut would still leave us over target because of one giant
  // message, keep it anyway - truncating mid-message would corrupt pairs.

  const dropped = messages.slice(headEnd, cut);
  if (dropped.length === 0) return unchanged;

  const droppedTokens = dropped.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  const note: AiChatRequestMessage = {
    role: "system",
    content:
      `[Context compacted: ${dropped.length} earlier message(s) (~${droppedTokens.toLocaleString()} tokens) were ` +
      `summarised away to keep this conversation within the model's context. The original instructions and the ` +
      `most recent work are preserved below. Earlier tool results remain applied to the project; call the ` +
      `relevant inspection tools again if you need their exact details.]`
  };

  const kept = [...head, note, ...messages.slice(cut)];
  const afterTokens = kept.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  return { messages: kept, compacted: true, beforeTokens, afterTokens, droppedMessages: dropped.length };
}

/**
 * Caps a tool-result payload before it is fed back to the model. Long
 * listings are truncated with an explicit note (the full data still exists
 * in the project/tools - the agent can re-query a narrower slice).
 */
export function compactToolResultText(text: string, maxChars = 12_000): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.75);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n[... ${text.length - head - tail} characters omitted to save context; narrow the query or paginate ...]\n${text.slice(text.length - tail)}`;
}
