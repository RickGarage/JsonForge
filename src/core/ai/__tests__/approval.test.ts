/**
 * Approval policy tests: destructive tools must not run without explicit
 * user approval by default, while ordinary edits run automatically.
 */
import { describe, expect, it } from "vitest";
import { ProjectController } from "../ProjectController";
import { AgentService } from "../AgentService";
import { ToolRegistry } from "../tools/ToolRegistry";
import { createBuiltinTools } from "../tools/BuiltinTools";
import { AiChatRequest, AiStreamEvent, AiToolCall } from "../types";
import { coreServices, installCoreServices } from "./testServices";

function scriptedModel(scripts: AiStreamEvent[][]) {
  let index = 0;
  const requests: AiChatRequest[] = [];
  return {
    requests,
    transport: (_providerId: string, request: AiChatRequest) => {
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
  controller.createProject("Approval Test", "approval_ns", "blank");
  history.clear();

  const tools = new ToolRegistry();
  tools.registerAll(createBuiltinTools(controller));
  const model = scriptedModel(scripts);
  const agent = new AgentService({ transport: model.transport, registry: tools });
  agent.setProvider("provider-1");
  return { project, history, controller, tools, agent };
}

/** Polls until the agent shows a pending approval for the given tool. */
async function waitForApproval(agent: AgentService, name: string): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 2000) {
    if (agent.getSnapshot().pendingApproval?.name === name) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`No approval request for ${name} appeared (pending: ${agent.getSnapshot().pendingApproval?.name})`);
}

describe("destructive operation approval", () => {
  it("defaults to requiring approval only for destructive tools", async () => {
    const { agent, tools } = await setup([]);
    expect(agent.getSettings().approvalPolicy).toBe("destructive");

    const defs = new Map(tools.list().map(tool => [tool.name, tool]));
    expect(agent.needsApproval(defs.get("delete_element"))).toBe(true);
    expect(agent.needsApproval(defs.get("add_element"))).toBe(false);
    expect(agent.needsApproval(defs.get("update_element_properties"))).toBe(false);
    expect(agent.needsApproval(defs.get("get_project_state"))).toBe(false);
  });

  it("classifies only delete_element as destructive among built-in tools", async () => {
    const { tools } = await setup([]);
    const destructive = tools
      .list()
      .filter(tool => tool.destructive)
      .map(tool => tool.name);
    expect(destructive).toEqual([
      "delete_element",
      "open_recent_project",
      "close_project",
      "remove_texture",
      "import_json_ui",
      "import_jfproject",
      "install_addon_to_world"
    ]);
    for (const tool of tools.list()) {
      if (tool.destructive) expect(tool.mutating).toBe(true);
    }
  });

  it("does not delete without approval when denied", async () => {
    const { project, controller, tools } = await setup([]);
    const panelId = (controller.addElement({ typeId: "panel", name: "precious" }) as { id: string }).id;

    const model = scriptedModel([
      [call("c3", "delete_element", { elementIds: [panelId] }), done],
      [{ type: "text-delta", delta: "Deleted." }, done]
    ]);
    const agent = new AgentService({ transport: model.transport, registry: tools });
    agent.setProvider("provider-1");
    const run = agent.send("Delete the precious panel");
    await waitForApproval(agent, "delete_element");

    // Still there while waiting for approval.
    expect(project.getRoot().findById(panelId)).not.toBeNull();
    const pending = agent.getSnapshot().pendingApproval!;
    expect(pending.destructive).toBe(true);
    expect(pending.description).toContain("Delete");
    // The default (no describeTarget) summary names the affected element id.
    expect(pending.targetSummary).toContain("element");
    expect(pending.targetSummary).toContain(panelId.slice(0, 12));

    agent.resolveApproval(false);
    await run;
    expect(project.getRoot().findById(panelId)).not.toBeNull();
    expect(agent.getSnapshot().activities[0].status).toBe("denied");
  });

  it("shows the tool name and affected element in the approval prompt", async () => {
    const { controller, tools } = await setup([]);
    const panelId = (controller.addElement({ typeId: "panel", name: "shop_panel" }) as { id: string }).id;

    const promptModel = scriptedModel([
      [call("c1", "delete_element", { elementIds: [panelId] }), done],
      [{ type: "text-delta", delta: "ok" }, done]
    ]);
    const agent = new AgentService({
      transport: promptModel.transport,
      registry: tools,
      describeTarget: (_name, args) => {
        const ids = (args["elementIds"] as string[]) ?? [];
        const names = ids.map(id => {
          const details = controller.getElementDetails(id) as { name: string; typeId: string };
          return `${details.name} (${details.typeId})`;
        });
        return `Delete: ${names.join(", ")}`;
      }
    });
    agent.setProvider("provider-1");

    const run = agent.send("Delete the shop panel");
    await waitForApproval(agent, "delete_element");
    const pending = agent.getSnapshot().pendingApproval!;
    expect(pending.name).toBe("delete_element");
    expect(pending.targetSummary).toBe("Delete: shop_panel (panel)");
    agent.resolveApproval(false);
    await run;
  });

  it("deletes after explicit approval", async () => {
    const { project, history, controller, tools } = await setup([]);
    const panelId = (controller.addElement({ typeId: "panel", name: "victim" }) as { id: string }).id;
    history.clear();

    const model = scriptedModel([
      [call("c1", "delete_element", { elementIds: [panelId] }), done],
      [{ type: "text-delta", delta: "Deleted." }, done]
    ]);
    const agent = new AgentService({ transport: model.transport, registry: tools });
    agent.setProvider("provider-1");
    const run = agent.send("Delete the panel");
    await waitForApproval(agent, "delete_element");
    agent.resolveApproval(true);
    await run;

    expect(project.getRoot().findById(panelId)).toBeNull();
    expect(agent.getSnapshot().activities[0].status).toBe("ok");
    // The delete was recorded and can be undone.
    expect(history.history()).toHaveLength(1);
    history.undo();
    expect(project.getRoot().findById(panelId)).not.toBeNull();
  });

  it("runs non-destructive edits automatically under the default policy", async () => {
    const { agent, project } = await setup([
      [call("c1", "add_element", { typeId: "panel", name: "auto_panel" }), done],
      [{ type: "text-delta", delta: "done" }, done]
    ]);
    await agent.send("Add a panel");
    expect(project.getRoot().children.map(c => c.name)).toEqual(["auto_panel"]);
    expect(agent.getSnapshot().pendingApproval).toBeNull();
    expect(agent.getSnapshot().activities[0].status).toBe("ok");
  });

  it("supports the stricter 'all-mutations' policy", async () => {
    const { agent, project } = await setup([
      [call("c1", "add_element", { typeId: "panel", name: "gated" }), done],
      [{ type: "text-delta", delta: "done" }, done]
    ]);
    agent.setSettings({ approvalPolicy: "all-mutations" });
    const run = agent.send("Add a panel");
    await waitForApproval(agent, "add_element");
    expect(project.getRoot().children).toHaveLength(0);
    agent.resolveApproval(false);
    await run;
    expect(project.getRoot().children).toHaveLength(0);
    expect(agent.getSnapshot().activities[0].status).toBe("denied");
  });

  it("keeps destructive approval on even if the legacy requireConfirmation flag is set false", async () => {
    const { agent, tools } = await setup([]);
    agent.setSettings({ requireConfirmation: false });
    expect(agent.getSettings().approvalPolicy).toBe("destructive");
    expect(agent.needsApproval(tools.get("delete_element"))).toBe(true);

    // The legacy true maps onto "all-mutations".
    agent.setSettings({ requireConfirmation: true });
    expect(agent.getSettings().approvalPolicy).toBe("all-mutations");
    expect(agent.needsApproval(tools.get("add_element"))).toBe(true);
  });

  it("only skips approval when the user explicitly selects 'never'", async () => {
    const { project, tools } = await setup([]);
    const panelId = (tools.get("add_element")!.handler({ typeId: "panel", name: "target" }, { runId: "setup" }) as {
      data?: { id: string };
    }).data!.id;
    expect(project.getRoot().findById(panelId)).not.toBeNull();

    const model = scriptedModel([
      [call("c1", "delete_element", { elementIds: [panelId] }), done],
      [{ type: "text-delta", delta: "deleted" }, done]
    ]);
    const agent = new AgentService({ transport: model.transport, registry: tools });
    agent.setSettings({ approvalPolicy: "never" });
    agent.setProvider("provider-1");
    await agent.send("Delete it");
    expect(project.getRoot().findById(panelId)).toBeNull();
    expect(agent.getSnapshot().pendingApproval).toBeNull();
  });

  it("cancel while waiting for approval denies the operation and ends the task", async () => {
    const { project, controller, tools } = await setup([]);
    const panelId = (controller.addElement({ typeId: "panel", name: "keep_me" }) as { id: string }).id;

    const model = scriptedModel([
      [call("c1", "delete_element", { elementIds: [panelId] }), done],
      [{ type: "text-delta", delta: "Deleted." }, done]
    ]);
    const agent = new AgentService({ transport: model.transport, registry: tools });
    agent.setProvider("provider-1");
    const run = agent.send("Delete the panel");
    await waitForApproval(agent, "delete_element");
    agent.cancel();
    await run;

    expect(project.getRoot().findById(panelId)).not.toBeNull();
    expect(agent.getSnapshot().status).toBe("idle");
    expect(agent.getSnapshot().activities[0].status).toBe("denied");
  });
});
