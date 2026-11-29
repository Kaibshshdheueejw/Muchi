"use strict";

const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, Menu, session, shell } = require("electron");

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["https:"]);
const ALLOWED_NAVIGATION_ORIGINS = new Set([
  "https://www.youtube.com",
  "https://www.youtube-nocookie.com",
]);
const ALLOWED_PERMISSIONS = new Set(["fullscreen"]);

let serverHandle = null;
let mainWindow = null;
let localOrigin = "";

function resolveServerEntry() {
  const packagedEntry = path.join(__dirname, "server.js");
  if (fs.existsSync(packagedEntry)) return packagedEntry;
  return path.join(__dirname, "..", "server.js");
}

function isAllowedInAppUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (localOrigin && parsed.origin === localOrigin) return true;
    if (ALLOWED_NAVIGATION_ORIGINS.has(parsed.origin)) return true;
    return false;
  } catch {
    return false;
  }
}

function openExternalSafe(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) return false;
    shell.openExternal(parsed.toString()).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

function setupSessionHardening() {
  const ses = session.defaultSession;
  if (!ses) return;

  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission));
  });

  if (typeof ses.setPermissionCheckHandler === "function") {
    ses.setPermissionCheckHandler((_webContents, permission) => {
      return ALLOWED_PERMISSIONS.has(permission);
    });
  }
}

function createMainWindow() {
  const iconPath = path.join(__dirname, "assets", "icon.ico");
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 500,
    minHeight: 620,
    title: "Muchi",
    backgroundColor: "#0d1110",
    autoHideMenuBar: true,
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });

  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedInAppUrl(url)) {
      return { action: "deny" };
    }
    openExternalSafe(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (isAllowedInAppUrl(url)) return;
    event.preventDefault();
    openExternalSafe(url);
  });

  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.loadURL(`${localOrigin}/`).catch((err) => {
    console.error("Failed to load Muchi desktop window:", err);
  });

  mainWindow = win;
  return win;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    setupSessionHardening();

    const serverPath = resolveServerEntry();
    const { startMuchiServer } = await import(pathToFileURL(serverPath).href);
    serverHandle = await startMuchiServer({
      host: "127.0.0.1",
      port: 0,
      userDataDir: app.getPath("userData"),
    });
    localOrigin = `http://127.0.0.1:${serverHandle.port}`;

    createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0 && localOrigin) {
        createMainWindow();
      }
    });
  }).catch((err) => {
    console.error("Muchi desktop bootstrap failed:", err);
    app.quit();
  });

  app.on("before-quit", async () => {
    if (serverHandle && typeof serverHandle.close === "function") {
      try {
        await serverHandle.close();
      } catch {}
      serverHandle = null;
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
