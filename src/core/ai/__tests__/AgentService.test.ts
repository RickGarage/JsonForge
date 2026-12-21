import { beforeEach, describe, expect, it } from "vitest";
import { ProjectController } from "../ProjectController";
import { coreServices, installCoreServices } from "./testServices";
import { ToolRegistry } from "../tools/ToolRegistry";
import { createBuiltinTools } from "../tools/BuiltinTools";
import { AgentService, AgentSnapshot } from "../AgentService";
import { AiChatRequest, AiStreamEvent, AiToolCall } from "../types";

/** Scripted model: yields the provided events for each successive request. */
function scriptedModel(scripts: AiStreamEvent[][]): {
  transport: (providerId: string, request: AiChatRequest, signal?: AbortSignal) => AsyncIterable<AiStreamEvent>;
  requests: AiChatRequest[];
} {
  const requests: AiChatRequest[] = [];
  let index = 0;
  return {
    requests,
    transport: (_providerId, request) => {
      requests.push(request);
      const script = scripts[Math.min(index, scripts.length - 1)] ?? [];
      index += 1;
      return (async function* () {
        for (const event of script) yield event;
      })();
    }
  };
}

function call(id: string, name: string, args: unknown): AiStreamEvent {
  return { type: "tool-calls", calls: [{ id, name, arguments: args } satisfies AiToolCall] };
}

async function setup(scripts: AiStreamEvent[][]) {
  await installCoreServices(false);
  const { project, history } = coreServices();
  project.close();
  const controller = new ProjectController({ notify: () => {} });
  controller.createProject("Agent Test", "agent_ns", "blank");
  history.clear();

  const tools = new ToolRegistry();
  tools.registerAll(createBuiltinTools(controller));
  const model = scriptedModel(scripts);
  const agent = new AgentService({ transport: model.transport, registry: tools });
  agent.setProvider("provider-1");
  return { project, controller, tools, agent, model, history };
}

describe("AgentService", () => {
  let snaps: AgentSnapshot[];

  beforeEach(() => {
    snaps = [];
  });

  it("streams an answer without tools", async () => {
    const { agent } = await setup([
      [
        { type: "text-delta", delta: "Hello " },
        { type: "text-delta", delta: "there" },
        { type: "done", finishReason: "stop" }
      ]
    ]);
    agent.subscribe(s => snaps.push(s));
    await agent.send("Say hi");

    const snap = agent.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.error).toBeNull();
    const session = snap.session!;
    expect(session.messages).toHaveLength(2);
    expect(session.messages[0]).toMatchObject({ role: "user", content: "Say hi" });
    expect(session.messages[1]).toMatchObject({ role: "assistant", content: "Hello there" });
    expect(session.title).toBe("Say hi");
    expect(snaps.some(s => s.streamingText.length > 0)).toBe(true);
  });

  it("runs a tool call, feeds the result back and finishes with a summary", async () => {
    const { agent, project, model } = await setup([
      [
        call("call_1", "add_element", { typeId: "panel", name: "box", properties: { size: [80, 60] } }),
        { type: "done", finishReason: "tool_calls" }
      ],
      [
        { type: "text-delta", delta: "Added the box panel (80x60)." },
        { type: "done", finishReason: "stop" }
      ]
    ]);

    await agent.send("Add a box panel");

    const root = project.getRoot();
    expect(root.children).toHaveLength(1);
    expect(root.children[0].name).toBe("box");
    expect(root.children[0].properties["size"]).toEqual([80, 60]);

    // Second request carried the tool result and the earlier assistant call.
    expect(model.requests).toHaveLength(2);
    const second = model.requests[1].messages;
    expect(second[1]).toMatchObject({ role: "user", content: "Add a box panel" });
    expect(second[2].toolCalls?.[0]).toMatchObject({ id: "call_1", name: "add_element" });
    expect(second[3]).toMatchObject({ role: "tool", toolCallId: "call_1" });
    expect(JSON.parse(second[3].content ?? "")).toMatchObject({ ok: true });
    expect(second[0].role).toBe("system");
    expect(second[0].content).toContain("box");

    const snap = agent.getSnapshot();
    expect(snap.activities).toHaveLength(1);
    expect(snap.activities[0].status).toBe("ok");
    expect(snap.activities[0].summary).toContain("box");
    expect(snap.activities[0].argsSummary).toContain("typeId=panel");
    expect(snap.session!.messages.map(m => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(snap.session!.messages[3].content).toBe("Added the box panel (80x60).");
  });

  it("chains several tool calls in one turn", async () => {
    const { agent, project } = await setup([
      [
        call("c1", "add_element", { typeId: "panel", name: "screen", properties: { size: [200, 100] } }),
        call("c2", "add_element", { typeId: "label", name: "title", properties: { text: "Hi" } }),
        { type: "done", finishReason: "tool_calls" }
      ],
      [{ type: "text-delta", delta: "Done" }, { type: "done", finishReason: "stop" }]
    ]);
    await agent.send("Make a screen with a title");
    expect(project.getRoot().children.map(c => c.name)).toEqual(["screen", "title"]);
    expect(agent.getSnapshot().activities.map(a => a.status)).toEqual(["ok", "ok"]);
  });

  it("feeds invalid tool arguments back as an error and lets the model retry", async () => {
    const { agent, project, model } = await setup([
      [
        call("bad_1", "add_element", { typeId: "label", properties: { color: "not-a-color" } }),
        { type: "done", finishReason: "tool_calls" }
      ],
      [
        call("good_1", "add_element", { typeId: "label", name: "fixed", properties: { color: "#ffffff" } }),
        { type: "done", finishReason: "tool_calls" }
      ],
      [{ type: "text-delta", delta: "Fixed it." }, { type: "done", finishReason: "stop" }]
    ]);
    await agent.send("Add a label");

    const snap = agent.getSnapshot();
    expect(snap.activities.map(a => a.status)).toEqual(["error", "ok"]);
    expect(snap.activities[0].error).toContain("hex color");
    const toolMessage = model.requests[1].messages.find(m => m.role === "tool");
    expect(toolMessage?.content).toContain("hex color");
    expect(project.getRoot().children[0].name).toBe("fixed");
  });

  it("reports a provider error and keeps the conversation retryable", async () => {
    const { agent } = await setup([
      [{ type: "error", message: "Authentication failed (HTTP 401). Check the API key." }]
    ]);
    await agent.send("Hello");
    const snap = agent.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.error).toContain("Authentication failed");
    // The empty assistant message is not left in history.
    expect(snap.session!.messages.map(m => m.role)).toEqual(["user"]);
    expect(agent.canRetry()).toBe(true);
  });

  it("retries the same request after a failure", async () => {
    const { agent, project } = await setup([
      [{ type: "error", message: "Network error" }],
      [
        call("c1", "add_element", { typeId: "panel", name: "after_retry" }),
        { type: "done", finishReason: "tool_calls" }
      ],
      [{ type: "text-delta", delta: "ok" }, { type: "done", finishReason: "stop" }]
    ]);
    await agent.send("Add a panel");
    expect(agent.getSnapshot().error).toBe("Network error");
    await agent.retry();
    expect(project.getRoot().children.map(c => c.name)).toEqual(["after_retry"]);
    expect(agent.getSnapshot().error).toBeNull();
  });

  it("stops at the iteration limit", async () => {
    const loopScript = [
      call("loop", "get_project_state", {}),
      { type: "done", finishReason: "tool_calls" } as AiStreamEvent
    ];
    const { agent } = await setup([loopScript]);
    agent.setSettings({ maxIterations: 3 });
    await agent.send("loop forever");
    const snap = agent.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.iteration).toBeLessThanOrEqual(3);
    expect(snap.error).toContain("Stopped after 3 steps");
  });

  it("cancels an in-flight run", async () => {
    await installCoreServices(false);
    const { project } = coreServices();
    project.close();
    const controller = new ProjectController({ notify: () => {} });
    controller.createProject("Cancel Test", "cancel_ns", "blank");

    const tools = new ToolRegistry();
    tools.registerAll(createBuiltinTools(controller));
    let cancelled = false;
    const agent = new AgentService({
      registry: tools,
      transport: (_p, _r, signal) =>
        (async function* () {
          yield { type: "text-delta", delta: "Partial" };
          await new Promise<void>(resolve => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          cancelled = true;
        })() as AsyncGenerator<AiStreamEvent>
    });
    agent.setProvider("provider-1");
    const run = agent.send("Write a long answer");
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(agent.getSnapshot().status).toBe("running");
    agent.cancel();
    await run;

    expect(cancelled).toBe(true);
    const snap = agent.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.statusLine).toBe("Stopped by user");
    expect(snap.session!.messages[1].content).toBe("Partial");
  });

  it("holds mutating tools for approval when confirmation is enabled", async () => {
    const { agent, project } = await setup([
      [
        call("c1", "add_element", { typeId: "panel", name: "gated" }),
        { type: "done", finishReason: "tool_calls" }
      ],
      [{ type: "text-delta", delta: "done" }, { type: "done", finishReason: "stop" }]
    ]);
    agent.setSettings({ requireConfirmation: true });
    const run = agent.send("Add a panel");
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(agent.getSnapshot().pendingApproval?.name).toBe("add_element");
    expect(project.getRoot().children).toHaveLength(0);
    agent.resolveApproval(false);
    await run;
    expect(project.getRoot().children).toHaveLength(0);
    expect(agent.getSnapshot().activities[0].status).toBe("denied");
  });

  it("keeps read-only tools running without approval even when confirmation is on", async () => {
    const { agent } = await setup([
      [call("c1", "get_project_state", {}), { type: "done", finishReason: "tool_calls" }],
      [{ type: "text-delta", delta: "ok" }, { type: "done", finishReason: "stop" }]
    ]);
    agent.setSettings({ requireConfirmation: true });
    await agent.send("What is in the project?");
    expect(agent.getSnapshot().activities[0].status).toBe("ok");
  });

  it("starts a new conversation and clears the current one", async () => {
    const { agent } = await setup([[{ type: "text-delta", delta: "hi" }, { type: "done", finishReason: "stop" }]]);
    await agent.send("first");
    const firstId = agent.getSnapshot().session!.id;

    agent.newConversation();
    expect(agent.getSnapshot().session!.id).not.toBe(firstId);
    expect(agent.getSnapshot().session!.messages).toHaveLength(0);
    expect(agent.getSnapshot().sessions).toHaveLength(2);

    agent.selectConversation(firstId);
    expect(agent.getSnapshot().session!.messages).toHaveLength(2);
    agent.clearConversation();
    expect(agent.getSnapshot().session!.messages).toHaveLength(0);
  });

  it("reports a configuration error when no provider is set", async () => {
    const { agent } = await setup([[{ type: "done", finishReason: "stop" }]]);
    agent.setProvider(null);
    await agent.send("hello");
    expect(agent.getSnapshot().error).toContain("No AI provider");
  });

  it("includes project digest context in the system prompt", async () => {
    const { agent, model } = await setup([[{ type: "text-delta", delta: "ok" }, { type: "done", finishReason: "stop" }]]);
    await agent.send("What is here?");
    const system = model.requests[0].messages[0].content ?? "";
    expect(system).toContain("JsonForge AI Agent");
    expect(system).toContain('Project: "Agent Test"');
    expect(system).toContain("panel");
  });
});
