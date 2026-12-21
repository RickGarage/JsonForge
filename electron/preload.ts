import { contextBridge, ipcRenderer } from "electron";

const bridge = {
  platform: "electron" as const,

  fs: {
    readFile: (path: string, encoding?: BufferEncoding): Promise<string> =>
      ipcRenderer.invoke("fs:readFile", path, encoding),
    writeFile: (path: string, data: string): Promise<void> =>
      ipcRenderer.invoke("fs:writeFile", path, data),
    mkdir: (path: string): Promise<void> => ipcRenderer.invoke("fs:mkdir", path),
    readdir: (path: string): Promise<Array<{ name: string; isDirectory: boolean; isFile: boolean }>> =>
      ipcRenderer.invoke("fs:readdir", path),
    stat: (path: string): Promise<{ size: number; mtimeMs: number; isDir: boolean }> =>
      ipcRenderer.invoke("fs:stat", path),
    writeBinaryFile: (path: string, data: Uint8Array): Promise<void> =>
      ipcRenderer.invoke("fs:writeBinaryFile", path, data),
    rm: (path: string): Promise<void> => ipcRenderer.invoke("fs:rm", path)
  },

  worlds: {
    list: (): Promise<Array<{ path: string; name: string; folder: string }>> =>
      ipcRenderer.invoke("worlds:list")
  },

  dialog: {
    openFile: (filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> =>
      ipcRenderer.invoke("dialog:openFile", filters),
    openDirectory: (): Promise<string | null> => ipcRenderer.invoke("dialog:openDirectory"),
    saveFile: (defaultPath?: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> =>
      ipcRenderer.invoke("dialog:saveFile", defaultPath, filters)
  },

  file: {
    consumeOpenRequest: (): Promise<string | null> => ipcRenderer.invoke("file:consumeOpenRequest"),
    onOpenRequest(handler: (path: string) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, path: string | null) => {
        if (path) handler(path);
      };
      ipcRenderer.on("file:openRequested", listener);
      return () => ipcRenderer.removeListener("file:openRequested", listener);
    }
  },

  menu: {
    on: (channel: string, handler: () => void): (() => void) => {
      const listener = () => handler();
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    }
  },

  ai: {
    getState: () => ipcRenderer.invoke("ai:getState"),
    saveProvider: (input: unknown) => ipcRenderer.invoke("ai:saveProvider", input),
    removeProvider: (id: string) => ipcRenderer.invoke("ai:removeProvider", id),
    setActive: (id: string | null) => ipcRenderer.invoke("ai:setActive", id),
    clearApiKey: (id: string) => ipcRenderer.invoke("ai:clearApiKey", id),
    testConnection: (request: unknown) => ipcRenderer.invoke("ai:testConnection", request),
    chat: (runId: string, providerId: string, request: unknown, context?: unknown): Promise<void> =>
      ipcRenderer.invoke("ai:chat", { runId, providerId, request, context }),
    setReliabilitySettings: (settings: unknown): Promise<void> => ipcRenderer.invoke("ai:setReliabilitySettings", settings),
    getReliabilitySnapshot: (): Promise<unknown> => ipcRenderer.invoke("ai:getReliabilitySnapshot"),
    clearReliabilityStats: (): Promise<unknown> => ipcRenderer.invoke("ai:clearReliabilityStats"),
    onReliabilityEvent: (handler: (event: unknown) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: unknown) => handler(payload);
      ipcRenderer.on("ai:reliability-event", listener);
      return () => ipcRenderer.removeListener("ai:reliability-event", listener);
    },
    cancel: (runId: string): Promise<void> => ipcRenderer.invoke("ai:cancel", runId),
    onEvent: (handler: (payload: { runId: string; event: unknown }) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { runId: string; event: unknown }) => handler(payload);
      ipcRenderer.on("ai:event", listener);
      return () => ipcRenderer.removeListener("ai:event", listener);
    }
  },

  notify: {
    show: (payload: { id: string; title: string; body?: string }): Promise<void> =>
      ipcRenderer.invoke("notify:show", payload),
    onClicked: (handler: (id: string) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: { id: string }) => handler(payload.id);
      ipcRenderer.on("notify:clicked", listener);
      return () => ipcRenderer.removeListener("notify:clicked", listener);
    }
  },

  discord: {
    setActivity: (activity: {
      state?: string;
      details?: string;
      startTimestamp?: number;
      largeImageKey?: string;
      largeImageText?: string;
      smallImageKey?: string;
      smallImageText?: string;
    }): Promise<void> => ipcRenderer.invoke("discord:setActivity", activity),
    setIdle: (): Promise<void> => ipcRenderer.invoke("discord:setIdle")
  }
};

contextBridge.exposeInMainWorld("jsonforge", bridge);
