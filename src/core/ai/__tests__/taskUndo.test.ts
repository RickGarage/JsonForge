/**
 * Integration tests for per-task undo/redo grouping.
 *
 * One user request = one stable run id = one composite history entry. Every
 * tool call made while answering that request (across all model iterations)
 * is recorded into the same transaction, so one Undo reverts the whole task
 * and one Redo restores it. Independent requests and manual edits stay
 * separate undo steps.
 */
import { describe, expect, it } from "vitest";
import { ProjectController } from "../ProjectController";
import { AgentService } from "../AgentService";
import { ToolRegistry } from "../tools/ToolRegistry";
import { createBuiltinTools } from "../tools/BuiltinTools";
import { AiChatRequest, AiStreamEvent, AiToolCall } from "../types";
import { coreServices, installCoreServices } from "./testServices";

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

const done: AiStreamEvent = { type: "done", finishReason: "stop" };

async function setup(scripts: AiStreamEvent[][]) {
  await installCoreServices(false);
  const { project, history } = coreServices();
  project.close();
  const controller = new ProjectController({ notify: () => {} });
  controller.createProject("Undo Task Test", "undo_ns", "blank");
  history.clear();

  const tools = new ToolRegistry();
  tools.registerAll(createBuiltinTools(controller));
  const model = scriptedModel(scripts);
  const agent = new AgentService({
    transport: model.transport,
    registry: tools,
    onTaskStart: (runId, label) => controller.beginTask(runId, label),
    onTaskEnd: runId => controller.endTask(runId)
  });
  agent.setProvider("provider-1");
  return { project, history, controller, tools, agent, model };
}

describe("per-task undo/redo grouping", () => {
  it("groups a multi-step task into one Undo and one Redo", async () => {
    const { agent, project, history } = await setup([
      [
        call("c1", "add_element", { typeId: "panel", name: "shop_screen", properties: { size: [300, 200] } }),
        done
      ],
      [
        // Second iteration: children added in the same user request.
        call("c2", "add_element", { typeId: "label", name: "title", properties: { text: "Shop" } }),
        call("c3", "add_element", { typeId: "button", name: "buy", properties: { text: "Buy" } }),
        call("c4", "add_element", { typeId: "button", name: "close", properties: { text: "Close" } }),
        done
      ],
      [{ type: "text-delta", delta: "Built the shop screen." }, done]
    ]);

    await agent.send("Create a shop screen with a title, buy and close buttons.");

    // Six model/tool turns later the project has the panel and its children.
    expect(agent.getSnapshot().error).toBeNull();
    const root = project.getRoot();
    expect(root.children.map(c => c.name)).toEqual(["shop_screen", "title", "buy", "close"]);

    // ALL mutations from this task are a single history entry.
    expect(history.history()).toHaveLength(1);

    // One Undo removes the entire task.
    history.undo();
    expect(project.getRoot().children).toHaveLength(0);

    // One Redo restores the entire task.
    history.redo();
    expect(project.getRoot().children.map(c => c.name)).toEqual(["shop_screen", "title", "buy", "close"]);
  });

  it("keeps the next independent task as a separate Undo operation", async () => {
    const { agent, project, history } = await setup([
      // Task 1
      [
        call("t1a", "add_element", { typeId: "panel", name: "task_one_panel" }),
        call("t1b", "add_element", { typeId: "label", name: "task_one_label" }),
        done
      ],
      [{ type: "text-delta", delta: "Task one done." }, done],
      // Task 2
      [
        call("t2a", "add_element", { typeId: "panel", name: "task_two_panel" }),
        done
      ],
      [{ type: "text-delta", delta: "Task two done." }, done]
    ]);

    await agent.send("Add a panel and a label.");
    expect(project.getRoot().children.map(c => c.name)).toEqual(["task_one_panel", "task_one_label"]);
    expect(history.history()).toHaveLength(1);

    await agent.send("Add another panel.");
    expect(project.getRoot().children.map(c => c.name)).toEqual([
      "task_one_panel",
      "task_one_label",
      "task_two_panel"
    ]);
    // Task 2 is a second history entry, not merged into task 1.
    expect(history.history()).toHaveLength(2);

    // Undo once removes only task 2.
    history.undo();
    expect(project.getRoot().children.map(c => c.name)).toEqual(["task_one_panel", "task_one_label"]);

    // Undo again removes task 1.
    history.undo();
    expect(project.getRoot().children).toHaveLength(0);

    // Redo brings back one task at a time.
    history.redo();
    expect(project.getRoot().children.map(c => c.name)).toEqual(["task_one_panel", "task_one_label"]);
    history.redo();
    expect(project.getRoot().children.map(c => c.name)).toEqual([
      "task_one_panel",
      "task_one_label",
      "task_two_panel"
    ]);
  });

  it("does not merge manual edits with an agent task", async () => {
    const { agent, project, history, controller } = await setup([
      [
        call("t1", "add_element", { typeId: "panel", name: "from_agent" }),
        done
      ],
      [{ type: "text-delta", delta: "ok" }, done]
    ]);

    // A manual edit before the task is its own undo step.
    const manualId = (controller.addElement({ typeId: "label", name: "from_user" }) as { id: string }).id;
    expect(history.history()).toHaveLength(1);

    await agent.send("Add a panel.");
    expect(history.history()).toHaveLength(2);
    expect(project.getRoot().children.map(c => c.name)).toEqual(["from_user", "from_agent"]);

    // Manual edit after the task is another separate step.
    controller.updateElementProperties(manualId, { text: "hello" });
    expect(history.history()).toHaveLength(3);

    history.undo(); // manual property edit
    expect(project.getRoot().findById(manualId)?.properties["text"]).not.toBe("hello");
    history.undo(); // agent task
    expect(project.getRoot().children.map(c => c.name)).toEqual(["from_user"]);
    history.undo(); // manual add
    expect(project.getRoot().children).toHaveLength(0);
  });

  it("keeps a cancelled task undoable as one entry", async () => {
    await installCoreServices(false);
    const { project, history } = coreServices();
    project.close();
    const controller = new ProjectController({ notify: () => {} });
    controller.createProject("Cancel Undo", "cancel_undo", "blank");
    history.clear();

    const tools = new ToolRegistry();
    tools.registerAll(createBuiltinTools(controller));
    let iteration = 0;
    const agent = new AgentService({
      registry: tools,
      transport: (_providerId, _request, signal) =>
        (async function* () {
          iteration += 1;
          if (iteration === 1) {
            // First turn applies one real change.
            yield call("c1", "add_element", { typeId: "panel", name: "partial_panel" });
            yield { type: "done", finishReason: "tool_calls" } as AiStreamEvent;
            return;
          }
          // Second turn waits on the request until it is aborted.
          yield { type: "text-delta", delta: "Working" } as AiStreamEvent;
          await new Promise<void>(resolve => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        })() as AsyncGenerator<AiStreamEvent>,
      onTaskStart: (runId, label) => controller.beginTask(runId, label),
      onTaskEnd: runId => controller.endTask(runId)
    });
    agent.setProvider("provider-1");

    const run = agent.send("Add a panel then keep going forever.");
    await new Promise(resolve => setTimeout(resolve, 80));
    agent.cancel();
    await run;

    const snap = agent.getSnapshot();
    expect(snap.status).toBe("idle");
    expect(snap.statusLine).toBe("Stopped by user");

    // The already-applied change stayed in the project AND is one undo entry.
    expect(project.getRoot().children.map(c => c.name)).toEqual(["partial_panel"]);
    expect(history.history()).toHaveLength(1);
    history.undo();
    expect(project.getRoot().children).toHaveLength(0);
    // No dangling transaction left behind.
    expect(history.transactionActive()).toBe(false);
    expect(controller.activeTaskId()).toBeNull();
  });

  it("records only the successful calls of a partially failing task", async () => {
    const { agent, project, history } = await setup([
      [
        // Invalid: unknown parent id -> tool returns an error result, no change.
        call("bad", "add_element", { typeId: "panel", name: "broken", parentId: "does_not_exist" }),
        // Valid change in the same task.
        call("good1", "add_element", { typeId: "panel", name: "good_one" }),
        done
      ],
      [
        call("good2", "add_element", { typeId: "label", name: "good_two" }),
        done
      ],
      [{ type: "text-delta", delta: "Partially done." }, done]
    ]);

    await agent.send("Add panels.");

    const snap = agent.getSnapshot();
    expect(snap.activities.map(a => a.status)).toEqual(["error", "ok", "ok"]);
    expect(project.getRoot().children.map(c => c.name)).toEqual(["good_one", "good_two"]);

    // The failed call contributed no history command; the two successes are one entry.
    expect(history.history()).toHaveLength(1);
    history.undo();
    expect(project.getRoot().children).toHaveLength(0);
    history.redo();
    expect(project.getRoot().children.map(c => c.name)).toEqual(["good_one", "good_two"]);
  });

  it("hands the same runId to every tool call of one request and a new one to the next", async () => {
    const { agent, tools } = await setup([
      // Distinct arguments per call: identical read-only calls within one
      // task are now de-duplicated by the agent (0.5.0), which would hide
      // the run ids this test asserts on.
      [
        call("x1", "capture_ctx", { n: 1 }),
        call("x2", "capture_ctx", { n: 2 }),
        done
      ],
      [
        call("x3", "capture_ctx", { n: 3 }),
        done
      ],
      [{ type: "text-delta", delta: "captured" }, done],
      [call("y1", "capture_ctx", {}), done],
      [{ type: "text-delta", delta: "captured again" }, done]
    ]);

    const seen: string[] = [];
    tools.register({
      name: "capture_ctx",
      description: "test tool that records the run id it was invoked with",
      inputSchema: { type: "object", properties: { n: { type: "number" } }, additionalProperties: false },
      mutating: false,
      handler: (_args, ctx) => {
        seen.push(ctx.runId);
        return { ok: true, data: { runId: ctx.runId } };
      }
    });

    await agent.send("First task");
    await agent.send("Second task");

    // x1, x2 and x3 all ran for the first user request -> identical run id.
    expect(seen).toHaveLength(4);
    expect(seen[0]).toBeTruthy();
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).toBe(seen[0]);
    // The second request gets its own run id.
    expect(seen[3]).not.toBe(seen[0]);
  });

  it("labels the task undo entry with the user's request", async () => {
    const { agent, history } = await setup([
      [call("c1", "add_element", { typeId: "panel", name: "labeled_panel" }), done],
      [{ type: "text-delta", delta: "done" }, done]
    ]);

    await agent.send("Add a labeled panel to the HUD");
    const entries = history.history();
    expect(entries).toHaveLength(1);
    expect(entries[0].label).toBe("AI: Add a labeled panel to the HUD");
  });

  it("does not corrupt history when a task fails before any tool call", async () => {
    const { agent, history, project } = await setup([
      [{ type: "error", message: "Network error" } as AiStreamEvent],
      [{ type: "text-delta", delta: "ok" }, done]
    ]);

    await agent.send("Add something");
    expect(agent.getSnapshot().error).toBe("Network error");
    expect(history.history()).toHaveLength(0);
    expect(history.transactionActive()).toBe(false);

    // A later task still works and is undoable.
    await agent.retry();
    expect(project.getRoot().children).toHaveLength(0);
    expect(history.history()).toHaveLength(0);
  });
});
