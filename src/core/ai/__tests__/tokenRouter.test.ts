/**
 * TokenRouter preset + protocol tests.
 *
 * Everything runs against injected mock fetches/chat functions - no live
 * TokenRouter account, no paid keys. Verifies: preset detection, model
 * catalog handling, Bearer auth + endpoint shape, SSE streaming with
 * usage chunks, Retry-After surfacing, and the Agent compatibility probe
 * verdicts (pass / partial / incompatible).
 */
import { describe, expect, it, vi } from "vitest";
import {
  TOKENROUTER_BASE_URL,
  TOKENROUTER_MODEL_CATALOG,
  isTokenRouterConfig,
  tokenRouterModelInfo
} from "../providers/TokenRouter";
import { runAgentCompatibilityTest } from "../providers/TokenRouterCompatibility";
import type { ProbeChatFn } from "../providers/TokenRouterCompatibility";
import { buildChatRequestBody, streamChatCompletion } from "../AiProviderClient";
import type { AiChatRequest, AiProviderConfig, AiStreamEvent } from "../types";

const CONFIG: AiProviderConfig = {
  id: "tr1",
  name: "TokenRouter",
  baseUrl: TOKENROUTER_BASE_URL,
  model: "deepseek/deepseek-v4.1-flash-1214-free",
  apiKey: "sk-tokenrouter-test"
};
const REQUEST: AiChatRequest = { messages: [{ role: "user", content: "hi" }], tools: [] };

async function collect(gen: AsyncIterable<AiStreamEvent>): Promise<AiStreamEvent[]> {
  const out: AiStreamEvent[] = [];
  for await (const event of gen) out.push(event);
  return out;
}

describe("TokenRouter preset", () => {
  it("detects the official API host (and only it)", () => {
    expect(isTokenRouterConfig({ baseUrl: "https://api.tokenrouter.com/v1" })).toBe(true);
    expect(isTokenRouterConfig({ baseUrl: "https://tokenrouter.com/v1" })).toBe(true);
    expect(isTokenRouterConfig({ baseUrl: "https://api.tokenrouter.io/v1" })).toBe(false);
    expect(isTokenRouterConfig({ baseUrl: "https://api.openai.com/v1" })).toBe(false);
    expect(isTokenRouterConfig({ baseUrl: "not a url" })).toBe(false);
    expect(isTokenRouterConfig({ baseUrl: "" })).toBe(false);
  });

  it("derives upstream/name for catalog and non-catalog ids", () => {
    const known = tokenRouterModelInfo("deepseek/deepseek-v4.1-flash-1214-free");
    expect(known.upstream).toBe("deepseek");
    expect(known.catalogVerified).toBe(true);
    const derived = tokenRouterModelInfo("acme/some-model-2");
    expect(derived.id).toBe("acme/some-model-2");
    expect(derived.upstream).toBe("acme");
    expect(derived.name).toBe("some-model-2");
    expect(derived.inputPricePer1M).toBeUndefined(); // never invented
    const bare = tokenRouterModelInfo("plain-model");
    expect(bare.upstream).toBe("");
    expect(bare.name).toBe("plain-model");
  });

  it("catalog examples all carry gateway-style ids", () => {
    expect(TOKENROUTER_MODEL_CATALOG.length).toBeGreaterThan(0);
    for (const entry of TOKENROUTER_MODEL_CATALOG) {
      expect(entry.id).toContain("/");
      expect(entry.upstream).toBe(entry.id.split("/")[0]);
    }
  });
});

describe("request shape", () => {
  it("asks for stream usage by default, and not when disabled/non-streaming", () => {
    const on = buildChatRequestBody(CONFIG, REQUEST, true);
    expect(on["stream_options"]).toEqual({ include_usage: true });
    const off = buildChatRequestBody({ ...CONFIG, requestStreamUsage: false }, REQUEST, true);
    expect(off["stream_options"]).toBeUndefined();
    const nonStream = buildChatRequestBody(CONFIG, REQUEST, false);
    expect(nonStream["stream_options"]).toBeUndefined();
    expect(on["model"]).toBe(CONFIG.model);
  });
});

describe("wire protocol (mock fetch)", () => {
  it("posts to /chat/completions with Bearer auth and parses SSE + usage chunk", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      "",
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3,"total_tokens":14}}',
      "",
      "data: [DONE]",
      ""
    ].join("\n");
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response(sse, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-ratelimit-limit-requests": "100",
        "x-ratelimit-remaining-requests": "99"
      }
    }));
    const events = await collect(streamChatCompletion(CONFIG, REQUEST, undefined, fetchMock));

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.tokenrouter.com/v1/chat/completions");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer sk-tokenrouter-test");
    const body = JSON.parse(init?.body as string);
    expect(body.model).toBe(CONFIG.model);
    expect(body.stream_options).toEqual({ include_usage: true });

    expect(events[0]).toMatchObject({ type: "meta", status: 200 });
    expect(events.filter(e => e.type === "text-delta").map(e => (e as { delta: string }).delta).join("")).toBe("Hello");
    expect(events.find(e => e.type === "usage")).toMatchObject({
      type: "usage",
      usage: { promptTokens: 11, completionTokens: 3, totalTokens: 14 }
    });
    expect(events[events.length - 1].type).toBe("done");
  });

  it("surfaces 429 status + Retry-After from headers", async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: "Rate limit exceeded", code: "rate_limit_exceeded" } }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } }
    ));
    const events = await collect(streamChatCompletion(CONFIG, REQUEST, undefined, fetchMock));
    expect(events[0]).toMatchObject({ type: "meta", status: 429 });
    expect(events[1]).toMatchObject({ type: "error", status: 429, retryAfterMs: 7000, safeToReplay: true });
  });

  it("keeps the API key out of error messages", async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: "Incorrect API key provided" } }),
      { status: 401, headers: { "content-type": "application/json" } }
    ));
    const events = await collect(streamChatCompletion(CONFIG, REQUEST, undefined, fetchMock));
    const errorEvent = events.find(e => e.type === "error") as { message: string };
    expect(errorEvent.message).not.toContain("sk-tokenrouter-test");
  });
});

describe("Agent compatibility test", () => {
  /** Builds a fake transport whose behaviour depends on the probe shape. */
  function fakeChat(behaviour: "full" | "text-only" | "auth-fail"): ProbeChatFn {
    return async function* (request) {
      const isToolProbe = request.tools.some(t => t.name === "jf_probe_ping");
      const hasToolResult = request.messages.some(m => m.role === "tool");
      const isCancellation = request.messages.some(
        m => typeof m.content === "string" && m.content.includes("Count from 1")
      );
      if (behaviour === "auth-fail") {
        yield { type: "error", status: 401, message: "Authentication failed (HTTP 401). Check the API key." };
        return;
      }
      if (isCancellation) {
        yield { type: "text-delta", delta: "1\n" };
        yield { type: "text-delta", delta: "2\n" };
        yield { type: "text-delta", delta: "3\n" };
        yield { type: "done", finishReason: "stop" };
        return;
      }
      if (hasToolResult) {
        yield { type: "text-delta", delta: "The probe echoed: hello" };
        yield { type: "done", finishReason: "stop" };
        return;
      }
      if (isToolProbe) {
        if (behaviour === "full") {
          yield {
            type: "tool-calls",
            calls: [{ id: "call_1", name: "jf_probe_ping", arguments: { message: "hello" } }]
          };
          yield { type: "done", finishReason: "tool_calls" };
        } else {
          yield { type: "text-delta", delta: "I cannot call tools." };
          yield { type: "done", finishReason: "stop" };
        }
        return;
      }
      // Basic probe.
      yield { type: "text-delta", delta: "ready" };
      yield { type: "usage", usage: { promptTokens: 9, completionTokens: 1, totalTokens: 10 } };
      yield { type: "done", finishReason: "stop" };
    };
  }

  it("certifies a fully-capable model (chat + streaming + tools + continuation)", async () => {
    const report = await runAgentCompatibilityTest({
      providerId: "tr1",
      model: CONFIG.model,
      chat: fakeChat("full")
    });
    expect(report.verdict).toBe("compatible");
    expect(report.profile.agentCompatible).toBe(true);
    expect(report.profile.toolCalling).toBe(true);
    expect(report.profile.multiRoundTools).toBe(true);
    expect(report.profile.usageReporting).toBe(true);
    expect(report.probes.find(p => p.id === "tool-calling")?.status).toBe("pass");
  });

  it("marks a text-only model partial - basic connection success is NOT agent compatibility", async () => {
    const report = await runAgentCompatibilityTest({
      providerId: "tr1",
      model: CONFIG.model,
      chat: fakeChat("text-only")
    });
    expect(report.verdict).toBe("partial");
    expect(report.profile.agentCompatible).toBe(false);
    expect(report.profile.toolCalling).toBeUndefined(); // inconclusive, not assumed
    expect(report.probes.find(p => p.id === "tool-calling")?.status).toBe("inconclusive");
    expect(report.probes.find(p => p.id === "multi-round-tools")?.status).toBe("skipped");
  });

  it("marks an auth-rejected model incompatible", async () => {
    const report = await runAgentCompatibilityTest({
      providerId: "tr1",
      model: CONFIG.model,
      chat: fakeChat("auth-fail")
    });
    expect(report.verdict).toBe("incompatible");
    expect(report.probes.find(p => p.id === "basic-chat")?.status).toBe("fail");
    expect(report.profile.agentCompatible).toBe(false);
  });
});
