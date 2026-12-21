/**
 * @vitest-environment jsdom
 *
 * Checks the renderer wiring: an agent tool call refreshes the Zustand
 * project store (what Canvas, Hierarchy and Properties subscribe to) and the
 * agent store mirrors the run state.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useProjectStore } from "../projectStore";
import { useAgentStore } from "../agentStore";
import { coreServices, installCoreServices } from "../../core/ai/__tests__/testServices";

describe("renderer store wiring", () => {
  beforeEach(async () => {
    await installCoreServices(false);
    const { project, history } = coreServices();
    project.close();
    project.set(
      {
        id: "p1",
        name: "Store Test",
        namespace: "store_ns",
        rootId: "root",
        createdAt: Date.now(),
        updatedAt: Date.now()
      },
      (await import("../../core/element/ElementNode")).ElementNode.fromData({
        id: "root",
        typeId: "panel",
        name: "root",
        properties: { size: [384, 216], offset: [0, 0], anchor_from: "center", anchor_to: "center" },
        children: []
      })
    );
    history.clear();
    useProjectStore.getState().refreshFromServices();
  });

  it("bumps the project store version when the controller mutates the project", async () => {
    const { projectController } = await import("../agentStore");
    const before = useProjectStore.getState().version;
    projectController.addElement({ typeId: "panel", name: "from_agent" });
    expect(useProjectStore.getState().version).toBeGreaterThan(before);
    expect(useProjectStore.getState().canUndo).toBe(true);
    expect(coreServices().project.getRoot().children[0].name).toBe("from_agent");

    projectController.undo();
    expect(coreServices().project.getRoot().children).toHaveLength(0);
  });

  it("initialises the agent store without a provider and reports provider state", async () => {
    const store = useAgentStore.getState();
    await store.init();
    const state = useAgentStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.credentialStorage).toBe("session");
    expect(state.providers).toEqual([]);
    expect(state.snapshot.status).toBe("idle");
  });

  it("saves a provider and marks it active", async () => {
    await useAgentStore.getState().init();
    const saved = await useAgentStore.getState().saveProvider({
      name: "Unit provider",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k"
    });
    expect(saved?.hasApiKey).toBe(true);
    expect(useAgentStore.getState().activeProviderId).toBe(saved?.id);
    expect(useAgentStore.getState().snapshot.providerId).toBe(saved?.id);
  });

  it("refuses to send without a configured provider and shows an error", async () => {
    await useAgentStore.getState().init();
    // Clear whatever the previous test left active.
    await useAgentStore.getState().selectProvider(null);
    await useAgentStore.getState().send("hello");
    expect(useAgentStore.getState().providerError).toContain("No AI provider");
  });
});
