"use strict";
const { contextBridge, ipcRenderer } = require("electron");

const bridge = {
  platform: "electron",

  fs: {
    readFile: (path, encoding) => ipcRenderer.invoke("fs:readFile", path, encoding),
    writeFile: (path, data) => ipcRenderer.invoke("fs:writeFile", path, data),
    writeBinaryFile: (path, data) => ipcRenderer.invoke("fs:writeBinaryFile", path, data),
    mkdir: (path) => ipcRenderer.invoke("fs:mkdir", path),
    readdir: (path) => ipcRenderer.invoke("fs:readdir", path),
    stat: (path) => ipcRenderer.invoke("fs:stat", path)
  },

  ai: {
    getState: () => ipcRenderer.invoke("ai:getState"),
    saveProvider: (input) => ipcRenderer.invoke("ai:saveProvider", input),
    removeProvider: (id) => ipcRenderer.invoke("ai:removeProvider", id),
    setActive: (id) => ipcRenderer.invoke("ai:setActive", id),
    clearApiKey: (id) => ipcRenderer.invoke("ai:clearApiKey", id),
    testConnection: (request) => ipcRenderer.invoke("ai:testConnection", request),
    chat: (runId, providerId, request) => ipcRenderer.invoke("ai:chat", { runId, providerId, request }),
    cancel: (runId) => ipcRenderer.invoke("ai:cancel", runId),
    onEvent(handler) {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on("ai:event", listener);
      return () => ipcRenderer.removeListener("ai:event", listener);
    }
  },

  dialog: {
    openFile: (filters) => ipcRenderer.invoke("dialog:openFile", filters),
    openDirectory: () => ipcRenderer.invoke("dialog:openDirectory"),
    saveFile: (defaultPath, filters) => ipcRenderer.invoke("dialog:saveFile", defaultPath, filters)
  },

  file: {
    consumeOpenRequest: () => ipcRenderer.invoke("file:consumeOpenRequest"),
    onOpenRequest(handler) {
      const listener = (_event, path) => {
        if (path) handler(path);
      };
      ipcRenderer.on("file:openRequested", listener);
      return () => ipcRenderer.removeListener("file:openRequested", listener);
    }
  },

  menu: {
    on: (channel, handler) => {
      const listener = () => handler();
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    }
  },

  notify: {
    show: (payload) => ipcRenderer.invoke("notify:show", payload),
    onClicked(handler) {
      const listener = (_event, payload) => handler(payload && payload.id);
      ipcRenderer.on("notify:clicked", listener);
      return () => ipcRenderer.removeListener("notify:clicked", listener);
    }
  },

  discord: {
    setActivity: (activity) => ipcRenderer.invoke("discord:setActivity", activity),
    setIdle: () => ipcRenderer.invoke("discord:setIdle")
  }
};

contextBridge.exposeInMainWorld("jsonforge", bridge);
