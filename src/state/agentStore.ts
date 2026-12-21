/**
 * Renderer wiring for the AI agent: owns the single credential bridge, tool
 * registry, project controller and agent service, and mirrors their state
 * into a Zustand store for the React panels.
 */
import { create } from "zustand";
import { ProjectController } from "../core/ai/ProjectController";
import { ToolRegistry } from "../core/ai/tools/ToolRegistry";
import { createBuiltinTools } from "../core/ai/tools/BuiltinTools";
import { AgentService, AgentSettings, AgentSnapshot } from "../core/ai/AgentService";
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

export const agentService = new AgentService({
  transport: (providerId, request, signal) => aiBridge.chat(providerId, request, signal),
  registry: toolRegistry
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
}

let subscribed = false;

export const useAgentStore = create<AgentUiState>((set, get) => ({
  initialized: false,
  snapshot: agentService.getSnapshot(),
  providers: [],
  activeProviderId: null,
  credentialStorage: "session",
  secureStorageAvailable: false,
  providerMessage: null,
  providerError: null,
  testingConnection: false,
  connectionResult: null,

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
    try {
      const state = await aiBridge.getState();
      set({
        initialized: true,
        providers: state.providers,
        activeProviderId: state.activeId,
        credentialStorage: state.credentialStorage,
        secureStorageAvailable: state.secureStorageAvailable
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
      secureStorageAvailable: state.secureStorageAvailable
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
  }
}));
