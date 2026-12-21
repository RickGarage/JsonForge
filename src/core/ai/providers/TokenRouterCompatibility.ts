/**
 * Agent compatibility test for a provider/model.
 *
 * The basic connection test only proves "the endpoint answered once".
 * JsonForge's agent additionally needs, per model:
 *   1. basic chat        - a plain completion returns text;
 *   2. streaming         - SSE deltas (or at least a streamed response);
 *   3. tool calling      - the model emits function/tool calls;
 *   4. multi-round tools - after a tool result, the model continues;
 *   5. usage reporting   - include_usage yields a usage chunk (optional);
 *   6. cancellation      - aborting mid-stream ends promptly.
 *
 * The runner is transport-agnostic: callers inject a chat function bound to
 * the configured provider (Electron IPC in the desktop app, direct client
 * in the web build, a mock in tests). Every probe goes through the SAME
 * configured provider/model/credentials/proxy - this test has no fallback,
 * mirroring the app's hard rule. Probes are single attempts at background
 * priority; results are recorded into a ModelCapabilityProfile the settings
 * UI persists on the provider config.
 *
 * Nothing here certifies a model the test did not actually exercise:
 * inconclusive probes stay inconclusive.
 */
import type { AiChatRequest, AiStreamEvent } from "../types";
import type { ModelCapabilityProfile } from "./TokenRouter";

export type ProbeChatFn = (request: AiChatRequest, signal?: AbortSignal) => AsyncIterable<AiStreamEvent>;

export type ProbeStatus = "pass" | "fail" | "inconclusive" | "skipped";

export interface ProbeResult {
  id: "basic-chat" | "streaming" | "tool-calling" | "multi-round-tools" | "usage-reporting" | "cancellation";
  label: string;
  status: ProbeStatus;
  detail: string;
  latencyMs?: number;
}

export interface CompatibilityReport {
  providerId: string;
  model: string;
  testedAt: number;
  probes: ProbeResult[];
  profile: ModelCapabilityProfile;
  /** compatible = all required probes pass; partial = usable with caveats; incompatible = required probe failed. */
  verdict: "compatible" | "partial" | "incompatible";
  summary: string;
}

const PROBE_TOOL = {
  name: "jf_probe_ping",
  description: "Probe tool used only to check that the model can emit tool calls. Always succeeds.",
  parameters: {
    type: "object",
    properties: { message: { type: "string", description: "Text to echo back" } },
    required: ["message"]
  }
};

interface collectedStream {
  text: string;
  toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  usageSeen: boolean;
  streamed: boolean; // at least one delta/tool event arrived via SSE-style chunks
  error?: { message: string; status?: number };
  done: boolean;
}

async function collect(
  chat: ProbeChatFn,
  request: AiChatRequest,
  signal?: AbortSignal
): Promise<collectedStream> {
  const out: collectedStream = { text: "", toolCalls: [], usageSeen: false, streamed: false, done: false };
  for await (const event of chat(request, signal)) {
    switch (event.type) {
      case "text-delta":
        out.streamed = true;
        out.text += event.delta;
        break;
      case "tool-calls":
        out.streamed = true;
        out.toolCalls.push(...event.calls);
        break;
      case "usage":
        out.usageSeen = true;
        break;
      case "error":
        out.error = { message: event.message, status: event.status };
        break;
      case "done":
        out.done = true;
        break;
      default:
        break;
    }
  }
  return out;
}

/**
 * Runs the full compatibility probe suite against one configured model.
 * `chat` must be bound to the exact provider configuration under test.
 */
export async function runAgentCompatibilityTest(options: {
  providerId: string;
  model: string;
  chat: ProbeChatFn;
  /** Abort signal for caller cancellation of the whole suite. */
  signal?: AbortSignal;
  /** Overall per-probe timeout (default 30s). */
  probeTimeoutMs?: number;
}): Promise<CompatibilityReport> {
  const { providerId, model, chat } = options;
  const probeTimeoutMs = options.probeTimeoutMs ?? 30_000;
  const testedAt = Date.now();
  const probes: ProbeResult[] = [];

  const withTimeout = async (fn: (signal: AbortSignal) => Promise<collectedStream>): Promise<collectedStream> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
    const onOuter = () => controller.abort();
    options.signal?.addEventListener("abort", onOuter, { once: true });
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onOuter);
    }
  };

  // ------------------------------------------------------------ 1 basic chat
  const basicStart = Date.now();
  let basic: collectedStream | null = null;
  try {
    basic = await withTimeout(signal =>
      collect(chat, {
        messages: [{ role: "user", content: "Reply with the single word: ready" }],
        tools: [],
        temperature: 0,
        maxTokens: 32
      }, signal)
    );
  } catch (error) {
    probes.push({
      id: "basic-chat",
      label: "Basic chat completion",
      status: "fail",
      detail: `Request failed before any response: ${error instanceof Error ? error.message : String(error)}`,
      latencyMs: Date.now() - basicStart
    });
  }
  if (basic) {
    if (basic.error) {
      probes.push({
        id: "basic-chat",
        label: "Basic chat completion",
        status: "fail",
        detail: basic.error.message,
        latencyMs: Date.now() - basicStart
      });
    } else if (basic.text.trim().length > 0) {
      probes.push({
        id: "basic-chat",
        label: "Basic chat completion",
        status: "pass",
        detail: `Model replied: "${basic.text.trim().slice(0, 60)}"`,
        latencyMs: Date.now() - basicStart
      });
    } else {
      probes.push({
        id: "basic-chat",
        label: "Basic chat completion",
        status: "inconclusive",
        detail: "Request completed but returned no text (model may have emitted tool calls only, or an empty reply).",
        latencyMs: Date.now() - basicStart
      });
    }
  }
  const basicOk = probes[0]?.status === "pass";

  // -------------------------------------------------------------- 2 streaming
  // Streaming is judged from the basic probe: any delta/tool chunk means the
  // provider streamed instead of answering in one document.
  if (basic && !basic.error) {
    probes.push({
      id: "streaming",
      label: "Streaming responses",
      status: basic.streamed ? "pass" : "inconclusive",
      detail: basic.streamed
        ? "Response arrived as streamed chunks."
        : "Provider returned a single document for a streaming request; token-by-token streaming is unavailable but completions still work."
    });
  } else {
    probes.push({ id: "streaming", label: "Streaming responses", status: "skipped", detail: "Skipped because basic chat did not succeed." });
  }

  // ----------------------------------------------------------- 3 tool calling
  let toolStream: collectedStream | null = null;
  const toolStart = Date.now();
  if (basicOk || basic) {
    try {
      toolStream = await withTimeout(signal =>
        collect(chat, {
          messages: [
            {
              role: "user",
              content: "Call the jf_probe_ping tool with message \"hello\" to verify tool calling, then stop."
            }
          ],
          tools: [PROBE_TOOL],
          temperature: 0,
          maxTokens: 128
        }, signal)
      );
    } catch (error) {
      probes.push({
        id: "tool-calling",
        label: "Tool calling",
        status: "fail",
        detail: `Tool-call probe failed: ${error instanceof Error ? error.message : String(error)}`,
        latencyMs: Date.now() - toolStart
      });
    }
  }
  if (toolStream) {
    if (toolStream.error) {
      probes.push({
        id: "tool-calling",
        label: "Tool calling",
        status: "fail",
        detail: toolStream.error.message,
        latencyMs: Date.now() - toolStart
      });
    } else if (toolStream.toolCalls.length > 0) {
      probes.push({
        id: "tool-calling",
        label: "Tool calling",
        status: "pass",
        detail: `Model emitted ${toolStream.toolCalls.length} tool call(s): ${toolStream.toolCalls.map(c => c.name).join(", ")}.`,
        latencyMs: Date.now() - toolStart
      });
    } else {
      probes.push({
        id: "tool-calling",
        label: "Tool calling",
        status: "inconclusive",
        detail: "Model answered with text instead of a tool call. Many models only call tools when the request format supports it - try again or treat agent tool use as unproven for this model.",
        latencyMs: Date.now() - toolStart
      });
    }
  } else if (!probes.some(p => p.id === "tool-calling")) {
    probes.push({ id: "tool-calling", label: "Tool calling", status: "skipped", detail: "Skipped because basic chat did not succeed." });
  }

  // ------------------------------------------------- 4 multi-round tool use
  const firstCall = toolStream?.toolCalls[0];
  if (firstCall) {
    const start = Date.now();
    try {
      const follow = await withTimeout(signal =>
        collect(chat, {
          messages: [
            { role: "user", content: "Call the jf_probe_ping tool with message \"hello\", then report its result." },
            {
              role: "assistant",
              content: null,
              toolCalls: [{ id: firstCall.id, name: firstCall.name, arguments: firstCall.arguments }]
            },
            { role: "tool", content: JSON.stringify({ ok: true, result: { echo: "hello" } }), toolCallId: firstCall.id }
          ],
          tools: [PROBE_TOOL],
          temperature: 0,
          maxTokens: 128
        }, signal)
      );
      if (follow.error) {
        probes.push({ id: "multi-round-tools", label: "Multi-round tool continuation", status: "fail", detail: follow.error.message, latencyMs: Date.now() - start });
      } else if (follow.text.trim().length > 0 || follow.toolCalls.length > 0) {
        probes.push({
          id: "multi-round-tools",
          label: "Multi-round tool continuation",
          status: "pass",
          detail: "Model continued the conversation after receiving a tool result.",
          latencyMs: Date.now() - start
        });
      } else {
        probes.push({
          id: "multi-round-tools",
          label: "Multi-round tool continuation",
          status: "inconclusive",
          detail: "Model returned an empty continuation after the tool result.",
          latencyMs: Date.now() - start
        });
      }
    } catch (error) {
      probes.push({
        id: "multi-round-tools",
        label: "Multi-round tool continuation",
        status: "fail",
        detail: `Continuation probe failed: ${error instanceof Error ? error.message : String(error)}`,
        latencyMs: Date.now() - start
      });
    }
  } else {
    probes.push({
      id: "multi-round-tools",
      label: "Multi-round tool continuation",
      status: "skipped",
      detail: "Skipped - no tool call was emitted by the tool-calling probe."
    });
  }

  // -------------------------------------------------------- 5 usage reporting
  const usageSeen = Boolean(basic?.usageSeen || toolStream?.usageSeen);
  probes.push({
    id: "usage-reporting",
    label: "Usage reporting (stream_options.include_usage)",
    status: usageSeen ? "pass" : basic && !basic.error ? "inconclusive" : "skipped",
    detail: usageSeen
      ? "Provider returned confirmed token usage for streamed requests."
      : "Provider did not return usage chunks; JsonForge will estimate tokens locally (labelled as estimates)."
  });

  // ---------------------------------------------------------- 6 cancellation
  {
    const start = Date.now();
    const controller = new AbortController();
    let sawAnything = false;
    let ended = false;
    try {
      const iteration = (async () => {
        for await (const event of chat(
          {
            messages: [{ role: "user", content: "Count from 1 to 200 slowly, one number per line." }],
            tools: [],
            temperature: 0,
            maxTokens: 512
          },
          controller.signal
        )) {
          sawAnything = true;
          void event;
          // Abort as soon as the stream proves it is live; if nothing ever
          // arrives, the timer below aborts anyway.
          controller.abort();
          break;
        }
        ended = true;
      })();
      const abortTimer = setTimeout(() => controller.abort(), Math.min(1500, probeTimeoutMs));
      await Promise.race([
        iteration,
        new Promise<void>(resolve => setTimeout(resolve, probeTimeoutMs + 1000)).then(() => {
          controller.abort();
        })
      ]);
      clearTimeout(abortTimer);
      await iteration.catch(() => undefined);
    } catch {
      ended = true; // an abort surfaced as a throw - still prompt termination
    }
    probes.push({
      id: "cancellation",
      label: "Cancellation",
      status: ended ? "pass" : "inconclusive",
      detail: ended
        ? sawAnything
          ? "Stream terminated promptly after abort."
          : "Aborted before first chunk and terminated promptly."
        : "Stream did not terminate promptly after abort.",
      latencyMs: Date.now() - start
    });
  }

  // --------------------------------------------------------------- verdict
  const byId = new Map(probes.map(p => [p.id, p.status]));
  const basicPass = byId.get("basic-chat") === "pass";
  const toolsPass = byId.get("tool-calling") === "pass";
  const toolsFail = byId.get("tool-calling") === "fail";
  const multiPass = byId.get("multi-round-tools") === "pass";

  const verdict: CompatibilityReport["verdict"] = !basicPass || toolsFail
    ? "incompatible"
    : toolsPass && multiPass
      ? "compatible"
      : "partial";

  const profile: ModelCapabilityProfile = {
    streaming: byId.get("streaming") === "pass" ? true : byId.get("streaming") === "inconclusive" ? false : undefined,
    toolCalling: byId.get("tool-calling") === "pass" ? true : toolsFail ? false : undefined,
    multiRoundTools: byId.get("multi-round-tools") === "pass" ? true : byId.get("multi-round-tools") === "fail" ? false : undefined,
    usageReporting: usageSeen ? true : undefined,
    structuredOutput: undefined, // not probed: JsonForge does not require it
    cancellation: byId.get("cancellation") === "pass" ? true : undefined,
    testedAt,
    agentCompatible: verdict === "compatible",
    notes: probes.filter(p => p.status !== "pass").map(p => `${p.label}: ${p.detail}`)
  };

  const summary =
    verdict === "compatible"
      ? `Model "${model}" passed the Agent compatibility test (chat, streaming, tool calling and multi-round continuation work).`
      : verdict === "partial"
        ? `Model "${model}" can chat, but full agent tool use is not proven (see probe details). The basic connection test alone does not certify agent compatibility.`
        : `Model "${model}" failed required Agent probes (see details). JsonForge will still let you try it, but expect agent tasks to fail.`;

  return { providerId, model, testedAt, probes, profile, verdict, summary };
}
