"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const DEFAULT_AUTH_API_BASE = "https://muchi.twiarimascord.workers.dev";
const authBaseArg = process.argv.find((arg) => typeof arg === "string" && arg.startsWith("--muchi-auth-base="));
const rawAuthBase = authBaseArg ? authBaseArg.slice("--muchi-auth-base=".length) : DEFAULT_AUTH_API_BASE;
const authApiBase = String(rawAuthBase || DEFAULT_AUTH_API_BASE).trim().replace(/\/+$/, "");

contextBridge.exposeInMainWorld("muchiDesktop", Object.freeze({
  isDesktopApp: true,
  platform: process.platform,
  arch: process.arch,
  version: "1.10.5",
  authApiBase,
  openExternal: (url) => ipcRenderer.invoke("muchi:open-external", String(url || "")),
  onAuthCallback: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_event, url) => {
      if (typeof url === "string" && url.startsWith("muchi://")) cb(url);
    };
    ipcRenderer.on("muchi:auth-callback", handler);
    ipcRenderer.send("muchi:auth-listener-ready");
    return () => ipcRenderer.removeListener("muchi:auth-callback", handler);
  },
  discord: Object.freeze({
    update: (payload) => ipcRenderer.invoke("muchi:discord-update", payload && typeof payload === "object" ? payload : null),
    clear: () => ipcRenderer.invoke("muchi:discord-clear"),
    setEnabled: (enabled) => ipcRenderer.invoke("muchi:discord-set-enabled", Boolean(enabled)),
    getStatus: () => ipcRenderer.invoke("muchi:discord-status"),
  }),
}));
