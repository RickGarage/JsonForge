import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatRequestBody, streamChatCompletion, testProviderConnection } from "../AiProviderClient";
import { AiChatRequest, AiProviderConfig, AiStreamEvent } from "../types";

const config: AiProviderConfig = {
  id: "p1",
  name: "Test",
  baseUrl: "https://api.example.test/v1",
  model: "test-model",
  apiKey: "sk-secret-key",
  timeoutMs: 5000
};

const request: AiChatRequest = {
  messages: [
    { role: "system", content: "You are a test." },
    { role: "user", content: "Hello" }
  ],
  tools: [
    {
      name: "get_project_state",
      description: "Get state",
      parameters: { type: "object", properties: {} }
    }
  ],
  temperature: 0.1,
  maxTokens: 128
};

function sseResponse(chunks: string[], status = 200, contentType = "text/event-stream"): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, { status, headers: { "Content-Type": contentType } });
}

async function collect(gen: AsyncGenerator<AiStreamEvent>): Promise<AiStreamEvent[]> {
  const out: AiStreamEvent[] = [];
  for await (const event of gen) out.push(event);
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("buildChatRequestBody", () => {
  it("serialises messages, tools and sampling options", () => {
    const body = buildChatRequestBody(config, request, true);
    expect(body["model"]).toBe("test-model");
    expect(body["stream"]).toBe(true);
    expect(body["temperature"]).toBe(0.1);
    expect(body["max_tokens"]).toBe(128);
    expect(body["tool_choice"]).toBe("auto");
    expect((body["messages"] as Array<Record<string, unknown>>)[0]).toEqual({
      role: "system",
      content: "You are a test."
    });
    const tools = body["tools"] as Array<{ type: string; function: { name: string } }>;
    expect(tools[0].type).toBe("function");
    expect(tools[0].function.name).toBe("get_project_state");
  });

  it("serialises assistant tool calls and tool results", () => {
    const body = buildChatRequestBody(
      config,
      {
        tools: [],
        messages: [
          {
            role: "assistant",
            content: null,
            toolCalls: [{ id: "call_1", name: "add_element", arguments: { typeId: "panel" } }]
          },
          { role: "tool", content: '{"ok":true}', toolCallId: "call_1" }
        ]
      },
      true
    );
    const messages = body["messages"] as Array<Record<string, unknown>>;
    expect(messages[0]["content"]).toBeNull();
    expect(messages[0]["tool_calls"]).toEqual([
      {
        id: "call_1",
        type: "function",
        function: { name: "add_element", arguments: '{"typeId":"panel"}' }
      }
    ]);
    expect(messages[1]).toEqual({ role: "tool", content: '{"ok":true}', tool_call_id: "call_1" });
  });
});

describe("streamChatCompletion", () => {
  it("streams text deltas and finishes with done", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ])
    );
    vi.stubGlobal("fetch", fetchMock);

    const events = await collect(streamChatCompletion(config, request));
    const text = events.filter(e => e.type === "text-delta").map(e => (e as { delta: string }).delta).join("");
    expect(text).toBe("Hello");
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "stop" });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.example.test/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer sk-secret-key");
  });

  it("assembles streamed tool call fragments across chunks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"add_element","arguments":""}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"typeId\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"panel\\"}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          "data: [DONE]\n\n"
        ])
      )
    );
    const events = await collect(streamChatCompletion(config, request));
    const toolEvent = events.find(e => e.type === "tool-calls") as { calls: Array<{ id: string; name: string; arguments: unknown }> };
    expect(toolEvent).toBeDefined();
    expect(toolEvent.calls).toHaveLength(1);
    expect(toolEvent.calls[0]).toMatchObject({
      id: "call_a",
      name: "add_element",
      arguments: { typeId: "panel" }
    });
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("flags malformed tool arguments with a parse error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_b","function":{"name":"add_element","arguments":"{not json"}}]}}]}\n\n',
          "data: [DONE]\n\n"
        ])
      )
    );
    const events = await collect(streamChatCompletion(config, request));
    const toolEvent = events.find(e => e.type === "tool-calls") as { calls: Array<{ parseError?: string }> };
    expect(toolEvent.calls[0].parseError).toBeTruthy();
  });

  it("reports auth errors without leaking the key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: "Incorrect API key provided: sk-secret-key" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" }
        })
      )
    );
    const events = await collect(streamChatCompletion(config, request));
    // 0.5.0: a `meta` metadata event (status + headers) precedes the error.
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "meta", status: 401 });
    const event = events[1] as { type: string; message: string };
    expect(event.type).toBe("error");
    expect(event.message).toContain("Authentication failed");
    expect(event.message).toContain("Check the API key");
  });

  it("maps 429 and 500 to useful messages", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("slow down", { status: 429 })));
    const rateLimited = await collect(streamChatCompletion(config, request));
    expect(rateLimited[0]).toMatchObject({ type: "meta", status: 429 });
    expect((rateLimited[1] as { message: string }).message).toContain("Rate limited");
    expect((rateLimited[1] as { status?: number }).status).toBe(429);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("boom", { status: 503 })));
    const serverError = await collect(streamChatCompletion(config, request));
    expect((serverError[1] as { message: string }).message).toContain("HTTP 503");
  });

  it("surfaces network failures as error events", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const events = await collect(streamChatCompletion(config, request));
    expect((events[0] as { type: string; message: string }).type).toBe("error");
    expect((events[0] as { message: string }).message).toContain("Network error");
  });

  it("honours cancellation via AbortSignal", async () => {
    const controller = new AbortController();
    const abortingResponse = () =>
      new Promise<Response>((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    vi.stubGlobal("fetch", vi.fn(abortingResponse));
    setTimeout(() => controller.abort(), 10);
    const events = await collect(streamChatCompletion(config, request, controller.signal));
    expect((events[0] as { type: string; message: string }).message).toBe("Request cancelled.");
  });

  it("fails fast when no model is configured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const events = await collect(streamChatCompletion({ ...config, model: "" }, request));
    expect((events[0] as { message: string }).message).toContain("No model configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a non-streaming JSON response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "Full answer" }, finish_reason: "stop" }]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );
    const events = await collect(streamChatCompletion(config, request));
    // 0.5.0: response metadata is yielded first for the reliability layer.
    expect(events[0]).toMatchObject({ type: "meta", status: 200 });
    expect(events.slice(1)).toEqual([
      { type: "text-delta", delta: "Full answer" },
      { type: "done", finishReason: "stop" }
    ]);
  });

  it("appends a custom chat path and extra headers", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"])
    );
    vi.stubGlobal("fetch", fetchMock);
    await collect(
      streamChatCompletion(
        { ...config, baseUrl: "https://gateway.test/openai", chatPath: "v1/chat/completions", extraHeaders: { "X-Route": "abc" } },
        request
      )
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://gateway.test/openai/v1/chat/completions");
    expect((init.headers as Record<string, string>)["X-Route"]).toBe("abc");
  });
});

describe("testProviderConnection", () => {
  it("reports success with latency and the probe reply", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse(['data: {"choices":[{"delta":{"content":"ready"}}]}\n\n', "data: [DONE]\n\n"])
      )
    );
    const result = await testProviderConnection(config);
    expect(result.ok).toBe(true);
    expect(result.reply).toBe("ready");
    expect(typeof result.latencyMs).toBe("number");
  });

  it("reports failures with the provider message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 404 })));
    const result = await testProviderConnection(config);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("404");
  });
});
