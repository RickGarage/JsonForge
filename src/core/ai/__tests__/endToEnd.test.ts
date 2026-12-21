/**
 * End-to-end check over real HTTP: a local OpenAI-compatible server streams
 * SSE tool calls, the renderer-side credential bridge + AgentService run them
 * against a real project, and the result lands in the project and the undo
 * history. No mocks of fetch, no mocks of the provider client.
 */
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AiCredentialBridge } from "../AiCredentialBridge";
import { AgentService } from "../AgentService";
import { ProjectController } from "../ProjectController";
import { ToolRegistry } from "../tools/ToolRegistry";
import { createBuiltinTools } from "../tools/BuiltinTools";
import { AiChatRequest } from "../types";
import { coreServices, installCoreServices } from "./testServices";

interface ModelTurn {
  content?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
}

let server: Server;
let port = 0;
let turnPlan: ModelTurn[] = [];
const receivedRequests: AiChatRequest[] = [];
const receivedAuth: string[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
  });
}

function writeSse(res: ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function startServer(): Promise<number> {
  return new Promise(resolve => {
    server = createServer(async (req, res) => {
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      const auth = req.headers["authorization"];
      receivedAuth.push(typeof auth === "string" ? auth : "");
      if (auth !== "Bearer test-key-123") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      const body = JSON.parse(await readBody(req)) as { messages: AiChatRequest["messages"] };
      const request = body as unknown as AiChatRequest;
      receivedRequests.push(request);

      // A connection probe asks for a one-word reply.
      const last = request.messages[request.messages.length - 1];
      if (typeof last?.content === "string" && last.content.includes("Reply with the single word: ready")) {
        writeSse(res, [{ choices: [{ delta: { content: "ready" }, finish_reason: null }] }]);
        return;
      }

      const turn = turnPlan.shift() ?? { content: "Done." };
      if (turn.toolCalls && turn.toolCalls.length > 0) {
        // Stream the tool call in two argument fragments to exercise reassembly.
        const chunks: unknown[] = [];
        turn.toolCalls.forEach((call, index) => {
          const args = JSON.stringify(call.arguments);
          const mid = Math.ceil(args.length / 2);
          chunks.push({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index,
                      id: call.id,
                      type: "function",
                      function: { name: call.name, arguments: args.slice(0, mid) }
                    }
                  ]
                }
              }
            ]
          });
          chunks.push({
            choices: [
              { delta: { tool_calls: [{ index, function: { arguments: args.slice(mid) } }] } }
            ]
          });
        });
        chunks.push({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
        writeSse(res, chunks);
        return;
      }

      const text = turn.content ?? "";
      const chunks = text.split("").map(ch => ({ choices: [{ delta: { content: ch } }] }));
      chunks.push({ choices: [{ delta: {}, finish_reason: "stop" }] } as never);
      writeSse(res, chunks);
    });
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve(port);
    });
  });
}

class MemoryStorage {
  private data = new Map<string, string>();
  public getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  public setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

beforeAll(async () => {
  await startServer();
  (globalThis as unknown as { localStorage?: unknown }).localStorage = new MemoryStorage();
  (globalThis as unknown as { window?: unknown }).window = { localStorage: (globalThis as { localStorage?: unknown }).localStorage };
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

describe("AI agent end to end over HTTP", () => {
  let bridge: AiCredentialBridge;
  let agent: AgentService;
  let providerId: string;
  let project: ReturnType<typeof coreServices>["project"];
  let history: ReturnType<typeof coreServices>["history"];

  beforeEach(async () => {
    await installCoreServices(false);
    const services = coreServices();
    project = services.project;
    history = services.history;
    project.close();
    const controller = new ProjectController({ notify: () => {} });
    controller.createProject("Inventory UI", "inventory_ui", "blank");
    history.clear();

    const tools = new ToolRegistry();
    tools.registerAll(createBuiltinTools(controller));

    bridge = new AiCredentialBridge();
    const info = await bridge.saveProvider({
      name: "Test local provider",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "test-model",
      apiKey: "test-key-123"
    });
    providerId = info.id;

    agent = new AgentService({
      transport: (id, request, signal) => bridge.chat(id, request, signal),
      registry: tools,
      onTaskStart: (runId, label) => controller.beginTask(runId, label),
      onTaskEnd: runId => controller.endTask(runId)
    });
    agent.setProvider(providerId);
    receivedRequests.length = 0;
    receivedAuth.length = 0;
  });

  it("reports the provider state without exposing the key", async () => {
    const state = await bridge.getState();
    expect(state.credentialStorage).toBe("session");
    expect(state.providers[0].hasApiKey).toBe(true);
    expect(JSON.stringify(state)).not.toContain("test-key-123");
  });

  it("tests the connection against the real endpoint", async () => {
    const result = await bridge.testConnection({ providerId });
    expect(result.ok).toBe(true);
    expect(result.reply).toBe("ready");
    expect(receivedAuth[0]).toBe("Bearer test-key-123");
  });

  it("rejects a wrong key with a clear auth error", async () => {
    const bad = await bridge.saveProvider({
      name: "Wrong key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "test-model",
      apiKey: "wrong"
    });
    const result = await bridge.testConnection({ providerId: bad.id });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Authentication failed");
  });

  it("builds the 27-slot inventory through streamed tool calls and keeps it undoable", async () => {
    const rootId = project.getRoot().id;
    turnPlan = [
      {
        toolCalls: [
          {
            id: "call_screen",
            name: "add_element",
            arguments: {
              typeId: "panel",
              name: "inventory_screen",
              properties: { size: [260, 170], anchor_from: "center", anchor_to: "center" }
            }
          },
          {
            id: "call_bg",
            name: "add_element",
            arguments: {
              typeId: "image",
              name: "dark_background",
              parentId: rootId,
              properties: { size: [260, 170], color: "#111111", alpha: 0.85 }
            }
          }
        ]
      },
      { content: "Created the screen and background." }
    ];

    await agent.send("Create a Minecraft inventory interface with 27 slots, a dark background, and a close button.");
    expect(agent.getSnapshot().error).toBeNull();
    // The two add_element calls ran against the live project.
    expect(project.getRoot().children.map(c => c.name)).toEqual(["inventory_screen", "dark_background"]);

    // The tool results were sent back to the model in the second request.
    expect(receivedRequests).toHaveLength(2);
    const toolMessages = receivedRequests[1].messages.filter(m => m.role === "tool");
    expect(toolMessages).toHaveLength(2);
    expect(JSON.parse(toolMessages[0].content ?? "")).toMatchObject({ ok: true });

    // Now create 27 slots and a close button in a second turn (continues the conversation).
    const screenId = project.getRoot().children[0].id;
    turnPlan = [
      {
        toolCalls: Array.from({ length: 27 }, (_, i) => ({
          id: `slot_${i}`,
          name: "add_element",
          arguments: {
            typeId: "panel",
            name: `slot_${i + 1}`,
            parentId: screenId,
            properties: {
              size: [24, 24],
              anchor_from: "top_left",
              anchor_to: "top_left",
              offset: [(i % 9) * 26, Math.floor(i / 9) * 36]
            }
          }
        }))
      },
      {
        toolCalls: [
          {
            id: "call_close",
            name: "add_element",
            arguments: {
              typeId: "button",
              name: "close_button",
              parentId: screenId,
              properties: { size: [60, 18], text: "Close", offset: [94, -82], anchor_from: "top_middle", anchor_to: "top_middle" }
            }
          }
        ]
      },
      { content: "The inventory has 27 slots, a dark background and a close button." }
    ];

    await agent.send("Now add the 27 slots in a 9x3 grid and a close button.");
    expect(agent.getSnapshot().error).toBeNull();
    const screen = project.getRoot().findById(screenId)!;
    expect(screen.children).toHaveLength(28);
    expect(screen.children.filter(c => c.name.startsWith("slot_")).length).toBe(27);
    expect(screen.children.find(c => c.name === "close_button")).toBeTruthy();

    // Verify the slots are really in the project snapshot.
    const exportedJson = JSON.stringify(project.snapshot().root);
    expect(exportedJson).toContain("slot_27");
    expect(exportedJson).toContain("close_button");

    // The whole second user request (27 slots + close button) is ONE history
    // entry: a single undo removes all 28 elements at once.
    const beforeUndo = history.history().length;
    history.undo();
    expect(project.getRoot().findById(screenId)?.children.some(c => c.name === "close_button")).toBe(false);
    expect(project.getRoot().findById(screenId)?.children.filter(c => c.name.startsWith("slot_"))).toHaveLength(0);
    // The first request (screen + background) is a separate undo step.
    expect(history.history()).toHaveLength(beforeUndo - 1);
    history.undo();
    expect(project.getRoot().children).toHaveLength(0);
    // Redo restores both tasks wholesale.
    history.redo();
    history.redo();
    expect(project.getRoot().children).toHaveLength(2);
    expect(project.getRoot().findById(screenId)?.children).toHaveLength(28);

    // The final answer text was streamed and stored.
    const messages = agent.getSnapshot().session!.messages;
    const lastAssistant = [...messages].reverse().find(m => m.role === "assistant");
    expect(lastAssistant?.content).toContain("27 slots");
  });

  it("surfaces connection failures from an unreachable endpoint", async () => {
    const unreachable = await bridge.saveProvider({
      name: "Dead",
      baseUrl: "http://127.0.0.1:1/v1",
      model: "m",
      apiKey: "k",
      timeoutMs: 2000
    });
    agent.setProvider(unreachable.id);
    await agent.send("hello");
    expect(agent.getSnapshot().error).toMatch(/Network error/);
    expect(agent.getSnapshot().session!.messages.map(m => m.role)).toEqual(["user"]);
  });
});
