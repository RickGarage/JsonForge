/**
 * Renderer wiring for the AI agent: owns the single credential bridge, tool
 * registry, project controller and agent service, and mirrors their state
 * into a Zustand store for the React panels.
 */
import { create } from "zustand";
import { ProjectController } from "../core/ai/ProjectController";
import { ToolRegistry } from "../core/ai/tools/ToolRegistry";
import { createBuiltinTools } from "../core/ai/tools/BuiltinTools";
import { AgentService, AgentSettings, AgentSnapshot, AgentLifecycleEvent } from "../core/ai/AgentService";
import { Container } from "../core/di/Container";
import { ServiceRegistry } from "../core/base/ServiceRegistry";
import { NotificationService } from "../core/notifications/NotificationService";
import { AiCredentialBridge, AiProviderInput } from "../core/ai/AiCredentialBridge";
import { summarizeToolResult } from "../core/ai/toolSummaries";
import {
  AiConnectionTestResult,
  AiProviderConfig,
  AiProviderInfo,
  describeAiError
} from "../core/ai/types";

// ---------------------------------------------------------------- singletons

export const aiBridge = new AiCredentialBridge();
export const toolRegistry = new ToolRegistry();
export const projectController = new ProjectController();
if (toolRegistry.list().length === 0) {
  toolRegistry.registerAll(createBuiltinTools(projectController));
}
// Capability discovery reports the tools that are actually registered.
projectController.setToolNamesProvider(() => toolRegistry.names());

/** Routes agent lifecycle events to the notification center (task-level
 *  only - never per tool call, except exports and approval requests). */
function routeAgentEvent(event: AgentLifecycleEvent): void {
  try {
    if (!ServiceRegistry.get().has(NotificationService.NAME)) return;
    const notifications = Container.resolve<NotificationService>(NotificationService.NAME);
    const sessionId = event.sessionId || undefined;
    switch (event.type) {
      case "started":
        notifications.notify({
          category: "agent",
          title: "Agent task started",
          body: event.label,
          sessionId,
          fromAgent: true
        });
        break;
      case "completed":
        notifications.notify({
          category: "agent",
          title: "Agent task completed",
          body: `${event.label} — ${event.toolCount} tool call${event.toolCount === 1 ? "" : "s"}`,
          sessionId,
          important: true,
          fromAgent: true
        });
        break;
      case "failed":
        notifications.notify({
          category: "error",
          title: "Agent task failed",
          body: event.message,
          sessionId,
          fromAgent: true
        });
        break;
      case "approval-requested":
        notifications.notify({
          category: "approval",
          title: event.destructive ? "Approval needed for a destructive operation" : "Approval needed",
          body: `${event.name} is waiting for your decision.`,
          sessionId
        });
        break;
      case "milestone":
        notifications.notify({
          category: "export",
          title: "Export completed",
          body: event.summary ?? event.name,
          sessionId,
          important: true,
          fromAgent: true
        });
        break;
    }
  } catch {
    /* notifications are best-effort */
  }
}

export const agentService = new AgentService({
  transport: (providerId, request, signal, context) => aiBridge.chat(providerId, request, signal, context),
  registry: toolRegistry,
  onEvent: routeAgentEvent,
  // One user request = one history transaction: every tool call it makes is
  // recorded into the same composite command, so one Undo reverts the task.
  onTaskStart: (runId, label) => projectController.beginTask(runId, label),
  onTaskEnd: runId => projectController.endTask(runId),
  // Show element names rather than opaque ids in the approval prompt.
  describeTarget: (name, args) => {
    const ids = Array.isArray(args["elementIds"])
      ? (args["elementIds"] as unknown[])
      : args["elementId"] !== undefined
        ? [args["elementId"]]
        : [];
    if (ids.length === 0) return undefined;
    const labels: string[] = [];
    for (const raw of ids) {
      const id = String(raw);
      let label = id.slice(0, 12);
      try {
        const details = projectController.getElementDetails(id) as { name?: string; typeId?: string; path?: string };
        if (details?.name) label = `${details.name} (${details.typeId ?? "element"})`;
      } catch {
        /* element may not exist; keep the id */
      }
      labels.push(label);
    }
    const verb = name === "delete_element" ? "Delete" : "Affects";
    return `${verb}: ${labels.join(", ")}`;
  }
});
agentService.setToolSummarizer((name, args, result) => summarizeToolResult(name, args, result));

// ---------------------------------------------------------------- store

interface AgentUiState {
  initialized: boolean;
  snapshot: AgentSnapshot;
  providers: AiProviderInfo[];
  activeProviderId: string | null;
  credentialStorage: "safeStorage" | "session";
  secureStorageAvailable: boolean;
  storageBackend: string | null;
  storageDescription: string | null;
  providerMessage: string | null;
  providerError: string | null;
  testingConnection: boolean;
  connectionResult: AiConnectionTestResult | null;

  init(): Promise<void>;
  refreshProviders(): Promise<void>;
  selectProvider(id: string | null): Promise<void>;
  saveProvider(input: AiProviderInput): Promise<AiProviderInfo | null>;
  removeProvider(id: string): Promise<void>;
  clearApiKey(id: string): Promise<void>;
  testConnection(input: { providerId?: string; config?: AiProviderConfig }): Promise<AiConnectionTestResult>;
  clearConnectionResult(): void;
  clearProviderMessage(): void;

  send(text: string): Promise<void>;
  retry(): Promise<void>;
  cancel(): void;
  resolveApproval(approved: boolean): void;
  newConversation(): void;
  clearConversation(): void;
  selectConversation(id: string): void;
  updateSettings(patch: Partial<AgentSettings>): void;
  /** Syncs reliability-derived agent limits (turns, compaction, tool budget). */
  applyReliabilitySettings(settings: {
    maxTurns: number;
    contextCompactionEnabled: boolean;
    contextCompactAtTokens: number;
    maxToolCallsPerTask: number;
  }): void;
  approvalPolicy: import("../core/ai/AgentService").ApprovalPolicy;
  setApprovalPolicy(policy: import("../core/ai/AgentService").ApprovalPolicy): void;
}

const APPROVAL_STORAGE_KEY = "jsonforge.ai.approvalPolicy.v1";

/** Reads the persisted approval policy (defaults to the safe "destructive"). */
function loadApprovalPolicy(): import("../core/ai/AgentService").ApprovalPolicy {
  try {
    const stored = localStorage.getItem(APPROVAL_STORAGE_KEY);
    if (stored === "destructive" || stored === "all-mutations" || stored === "never") return stored;
  } catch {
    /* storage unavailable */
  }
  return "destructive";
}

let subscribed = false;

export const useAgentStore = create<AgentUiState>((set, get) => ({
  initialized: false,
  snapshot: agentService.getSnapshot(),
  providers: [],
  activeProviderId: null,
  credentialStorage: "session",
  secureStorageAvailable: false,
  storageBackend: null,
  storageDescription: null,
  providerMessage: null,
  providerError: null,
  testingConnection: false,
  connectionResult: null,
  approvalPolicy: loadApprovalPolicy(),

  setApprovalPolicy: policy => {
    try {
      localStorage.setItem(APPROVAL_STORAGE_KEY, policy);
    } catch {
      /* storage unavailable: the session still uses the policy */
    }
    agentService.setSettings({ approvalPolicy: policy });
    set({ approvalPolicy: policy, snapshot: agentService.getSnapshot() });
  },

  init: async () => {
    if (!subscribed) {
      subscribed = true;
      agentService.subscribe(snapshot => {
        const activeId = get().activeProviderId;
        if (snapshot.providerId !== activeId) agentService.setProvider(activeId);
        set({ snapshot });
      });
    }
    if (get().initialized) return;
    agentService.setSettings({ approvalPolicy: get().approvalPolicy });
    try {
      const state = await aiBridge.getState();
      set({
        initialized: true,
        providers: state.providers,
        activeProviderId: state.activeId,
        credentialStorage: state.credentialStorage,
        secureStorageAvailable: state.secureStorageAvailable,
        storageBackend: state.storageBackend ?? null,
        storageDescription: state.storageDescription ?? null
      });
      agentService.setProvider(state.activeId);
    } catch (error) {
      set({ initialized: true, providerError: describeAiError(error) });
    }
  },

  refreshProviders: async () => {
    const state = await aiBridge.getState();
    set({
      providers: state.providers,
      activeProviderId: state.activeId,
      credentialStorage: state.credentialStorage,
      secureStorageAvailable: state.secureStorageAvailable,
      storageBackend: state.storageBackend ?? null,
      storageDescription: state.storageDescription ?? null
    });
    agentService.setProvider(state.activeId);
  },

  selectProvider: async id => {
    await aiBridge.setActive(id);
    const state = await aiBridge.getState();
    set({ providers: state.providers, activeProviderId: state.activeId });
    agentService.setProvider(state.activeId);
  },

  saveProvider: async input => {
    try {
      const info = await aiBridge.saveProvider(input);
      const state = await aiBridge.getState();
      set({
        providers: state.providers,
        activeProviderId: state.activeId,
        credentialStorage: state.credentialStorage,
        secureStorageAvailable: state.secureStorageAvailable,
        storageBackend: state.storageBackend ?? null,
        storageDescription: state.storageDescription ?? null,
        providerError: null,
        providerMessage: `Saved provider "${info.name}".`
      });
      agentService.setProvider(state.activeId);
      return info;
    } catch (error) {
      set({ providerError: describeAiError(error), providerMessage: null });
      return null;
    }
  },

  removeProvider: async id => {
    await aiBridge.removeProvider(id);
    await get().refreshProviders();
    set({ providerMessage: "Provider removed." });
  },

  clearApiKey: async id => {
    await aiBridge.clearApiKey(id);
    await get().refreshProviders();
    set({ providerMessage: "API key cleared." });
  },

  testConnection: async input => {
    set({ testingConnection: true, connectionResult: null, providerError: null });
    try {
      const result = await aiBridge.testConnection(input);
      set({ connectionResult: result, testingConnection: false });
      return result;
    } catch (error) {
      const result: AiConnectionTestResult = { ok: false, message: describeAiError(error) };
      set({ connectionResult: result, testingConnection: false });
      return result;
    }
  },

  clearConnectionResult: () => set({ connectionResult: null }),
  clearProviderMessage: () => set({ providerMessage: null, providerError: null }),

  send: async text => {
    await get().init();
    if (!get().activeProviderId) {
      set({ providerError: "No AI provider configured. Open AI settings to add one." });
      return;
    }
    agentService.setProvider(get().activeProviderId);
    try {
      await agentService.send(text);
    } catch (error) {
      set({ providerError: describeAiError(error) });
    }
  },

  retry: async () => {
    agentService.setProvider(get().activeProviderId);
    await agentService.retry();
  },

  cancel: () => agentService.cancel(),
  resolveApproval: approved => agentService.resolveApproval(approved),
  newConversation: () => {
    agentService.newConversation();
  },
  clearConversation: () => {
    agentService.clearConversation();
  },
  selectConversation: id => {
    agentService.selectConversation(id);
  },
  updateSettings: patch => {
    agentService.setSettings(patch);
    set({ snapshot: agentService.getSnapshot() });
  },
  applyReliabilitySettings: settings => {
    agentService.setSettings({
      maxIterations: settings.maxTurns,
      contextCompactionEnabled: settings.contextCompactionEnabled,
      contextCompactAtTokens: settings.contextCompactAtTokens,
      maxToolCallsPerTask: settings.maxToolCallsPerTask
    });
  }
}));
