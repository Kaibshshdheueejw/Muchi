"use strict";

const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, Menu, session, shell, dialog, ipcMain } = require("electron");
const { createDiscordRpc } = require("./discord-rpc.cjs");

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["https:"]);
const ALLOWED_NAVIGATION_ORIGINS = new Set([
  "https://www.youtube.com",
  "https://www.youtube-nocookie.com",
]);
const ALLOWED_PERMISSIONS = new Set(["fullscreen"]);

let serverHandle = null;
let mainWindow = null;
let localOrigin = "";
let bootstrapCompleted = false;
let isQuitting = false;
let fatalShown = false;
let hasRelaunchedForGpu = false;
let hasReloadedRenderer = false;
let pendingAuthCallbackUrl = "";
let rendererAuthReady = false;
let discordRpc = null;

function getDiscordRpc() {
  if (!discordRpc) {
    discordRpc = createDiscordRpc({
      log: (level, message, err) => writeDesktopLog(level, message, err),
    });
  }
  return discordRpc;
}

function isTrustedIpcSender(event) {
  if (!localOrigin || !event) return false;
  try {
    const senderUrl = (event.senderFrame && event.senderFrame.url) || (event.sender && typeof event.sender.getURL === "function" ? event.sender.getURL() : "");
    if (!senderUrl) return false;
    return new URL(senderUrl).origin === localOrigin;
  } catch {
    return false;
  }
}

function sanitizeDiscordIpcPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const title = typeof raw.title === "string" ? raw.title : "";
  if (!title.trim()) return null;
  return {
    title: title.slice(0, 256),
    artist: typeof raw.artist === "string" ? raw.artist.slice(0, 256) : "",
    album: typeof raw.album === "string" ? raw.album.slice(0, 256) : "",
    artUrl: typeof raw.artUrl === "string" ? raw.artUrl.slice(0, 2048) : "",
    playing: Boolean(raw.playing),
    isRadio: Boolean(raw.isRadio),
    showProgress: raw.showProgress !== false,
    hideWhenPaused: raw.hideWhenPaused !== false,
    displayStyle: typeof raw.displayStyle === "string" ? raw.displayStyle.slice(0, 16) : "name",
    showButton: raw.showButton !== false,
    durationMs: Number.isFinite(Number(raw.durationMs)) ? Number(raw.durationMs) : 0,
    positionMs: Number.isFinite(Number(raw.positionMs)) ? Number(raw.positionMs) : 0,
    seekBucket: Number.isFinite(Number(raw.seekBucket)) ? Number(raw.seekBucket) : 0,
  };
}

const DEFAULT_AUTH_API_BASE = "https://muchi.twiarimascord.workers.dev";
const AUTH_API_BASE = String(process.env.MUCHI_AUTH_API_BASE || DEFAULT_AUTH_API_BASE).trim().replace(/\/+$/, "");

function extractMuchiAuthUrl(argv) {
  if (!Array.isArray(argv)) return "";
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    const trimmed = arg.trim().replace(/^["']|["']$/g, "");
    if (trimmed.startsWith("muchi://")) return trimmed;
  }
  return "";
}

function dispatchAuthCallback(rawUrl) {
  const url = String(rawUrl || "").trim();
  if (!url.startsWith("muchi://")) return false;
  if (mainWindow && !mainWindow.isDestroyed() && rendererAuthReady) {
    mainWindow.webContents.send("muchi:auth-callback", url);
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return true;
  }
  pendingAuthCallbackUrl = url;
  return false;
}

function getUserDataDir() {
  try {
    return app.getPath("userData");
  } catch {
    return path.join(os.tmpdir(), "muchi-desktop");
  }
}

function getLogFilePath() {
  return path.join(getUserDataDir(), "desktop.log");
}

function formatErr(err) {
  if (!err) return "Unknown error";
  if (err instanceof Error) return err.stack || err.message || String(err);
  return String(err);
}

function writeDesktopLog(level, message, err) {
  try {
    const logPath = getLogFilePath();
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 512 * 1024) {
        const tail = fs.readFileSync(logPath, "utf8").slice(-128 * 1024);
        fs.writeFileSync(logPath, tail, "utf8");
      }
    } catch {}
    const line = `[${new Date().toISOString()}] [${level}] ${message}${err ? `\n${formatErr(err)}` : ""}\n`;
    fs.appendFileSync(logPath, line, "utf8");
  } catch {}
}

function showFatalStartupError(title, detail) {
  if (fatalShown || isQuitting) return;
  fatalShown = true;
  const logPath = getLogFilePath();
  const body = `${String(detail || "Unknown startup error")}\n\nDiagnostic log:\n${logPath}`;
  try {
    dialog.showErrorBox(title, body);
  } catch {}
}

process.on("uncaughtException", (err) => {
  writeDesktopLog("FATAL", "Uncaught exception in main process", err);
  if (!isQuitting) {
    showFatalStartupError("Muchi Startup Error", formatErr(err));
  }
  app.exit(1);
});

process.on("unhandledRejection", (reason) => {
  writeDesktopLog("ERROR", "Unhandled promise rejection in main process", reason);
  if (!bootstrapCompleted && !isQuitting) {
    showFatalStartupError("Muchi Startup Error", formatErr(reason));
    app.exit(1);
  }
});

if (typeof app.setAppUserModelId === "function") {
  app.setAppUserModelId("com.kaibshshdheueejw.muchi");
}

try {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient("muchi", process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient("muchi");
  }
} catch (err) {
  writeDesktopLog("WARN", "Could not register muchi:// protocol handler", err);
}

const initialDeepLink = extractMuchiAuthUrl(process.argv);
if (initialDeepLink) pendingAuthCallbackUrl = initialDeepLink;

app.on("open-url", (event, url) => {
  if (typeof url === "string" && url.startsWith("muchi://")) {
    event.preventDefault();
    dispatchAuthCallback(url);
  }
});

// Keep V8 memory footprint lightweight across 4-8 GB Windows systems.
app.commandLine.appendSwitch("js-flags", "--max-old-space-size=384");

const gpuFlagPath = path.join(getUserDataDir(), "gpu-fallback.flag");
const gpuFallbackActive = fs.existsSync(gpuFlagPath)
  || process.argv.includes("--disable-gpu")
  || process.argv.includes("--safe-mode");

if (gpuFallbackActive) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu-compositing");
  writeDesktopLog("INFO", "Software GPU fallback mode enabled");
}

function triggerGpuFallbackRelaunch(reason) {
  if (hasRelaunchedForGpu || isQuitting || process.argv.includes("--muchi-gpu-retried")) {
    return false;
  }
  hasRelaunchedForGpu = true;
  writeDesktopLog("WARN", `Activating persistent GPU software fallback and relaunching (${reason})`);
  try {
    fs.mkdirSync(path.dirname(gpuFlagPath), { recursive: true });
    fs.writeFileSync(gpuFlagPath, `${new Date().toISOString()} ${reason}\n`, "utf8");
  } catch {}
  try {
    const args = process.argv.slice(1).filter((arg) => arg !== "--muchi-gpu-retried");
    args.push("--disable-gpu", "--muchi-gpu-retried");
    app.relaunch({ args });
  } catch (err) {
    writeDesktopLog("ERROR", "Failed to schedule GPU fallback relaunch", err);
    return false;
  }
  app.exit(0);
  return true;
}

app.on("child-process-gone", (_event, details) => {
  if (!details || details.reason === "clean-exit") return;
  writeDesktopLog("WARN", `Child process gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`);
  if (details.type === "GPU" && (details.reason === "crashed" || details.reason === "launch-failed")) {
    triggerGpuFallbackRelaunch(`child-process-gone:${details.reason}`);
  }
});

async function loadServerModule() {
  const bundledPath = path.join(__dirname, "build", "server.cjs");
  if (app.isPackaged) {
    if (!fs.existsSync(bundledPath)) {
      throw new Error(`Bundled server missing from packaged app: ${bundledPath}`);
    }
    return require(bundledPath);
  }
  if (fs.existsSync(bundledPath)) {
    return require(bundledPath);
  }
  const devServerPath = path.join(__dirname, "..", "server.js");
  return await import(pathToFileURL(devServerPath).href);
}

function resolvePublicDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "public");
  }
  return path.join(__dirname, "..", "public");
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
    backgroundColor: "#101514",
    autoHideMenuBar: true,
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: [`--muchi-auth-base=${AUTH_API_BASE}`],
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      backgroundThrottling: true,
    },
  });

  let showFallbackTimer = setTimeout(() => {
    showFallbackTimer = null;
    if (!win.isDestroyed() && !win.isVisible()) {
      writeDesktopLog("WARN", "Window ready-to-show exceeded 3000ms; showing window");
      win.show();
    }
  }, 3000);

  win.once("ready-to-show", () => {
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    if (!win.isDestroyed()) win.show();
  });

  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    const msg = `Main window failed to load (${errorCode}: ${errorDescription}) at ${validatedURL}`;
    writeDesktopLog("ERROR", msg);
    if (!win.isDestroyed() && !win.isVisible()) win.show();
    if (!isQuitting) {
      showFatalStartupError("Muchi Failed to Load", msg);
    }
  });

  win.webContents.on("render-process-gone", (_event, details) => {
    if (!details || details.reason === "clean-exit") return;
    writeDesktopLog("ERROR", `Renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`);
    if (isQuitting) return;
    if (details.reason === "launch-failed" && !gpuFallbackActive) {
      if (triggerGpuFallbackRelaunch("render-process-gone:launch-failed")) return;
    }
    if (!hasReloadedRenderer && !win.isDestroyed() && localOrigin) {
      hasReloadedRenderer = true;
      win.loadURL(`${localOrigin}/`).catch((err) => {
        writeDesktopLog("ERROR", "Renderer recovery loadURL failed", err);
      });
    } else {
      showFatalStartupError("Muchi Renderer Error", `Renderer exited unexpectedly (${details.reason}).`);
    }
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

  win.webContents.on("did-finish-load", () => {
    if (pendingAuthCallbackUrl && rendererAuthReady) {
      const next = pendingAuthCallbackUrl;
      pendingAuthCallbackUrl = "";
      dispatchAuthCallback(next);
    }
  });

  win.on("closed", () => {
    if (showFallbackTimer) {
      clearTimeout(showFallbackTimer);
      showFallbackTimer = null;
    }
    rendererAuthReady = false;
    if (mainWindow === win) mainWindow = null;
  });

  win.loadURL(`${localOrigin}/`).catch((err) => {
    const message = formatErr(err);
    if (message.includes("ERR_ABORTED")) return;
    writeDesktopLog("ERROR", "Failed to load Muchi desktop window", err);
    if (!isQuitting) {
      showFatalStartupError("Muchi Failed to Load", message);
    }
  });

  mainWindow = win;
  return win;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    const deepLink = extractMuchiAuthUrl(commandLine);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    if (deepLink) dispatchAuthCallback(deepLink);
  });

  ipcMain.handle("muchi:open-external", (_event, rawUrl) => {
    return openExternalSafe(rawUrl);
  });

  ipcMain.handle("muchi:discord-update", (event, rawPayload) => {
    if (!isTrustedIpcSender(event)) return { ok: false };
    const payload = sanitizeDiscordIpcPayload(rawPayload);
    if (!payload) return getDiscordRpc().clear();
    return getDiscordRpc().update(payload);
  });

  ipcMain.handle("muchi:discord-clear", (event) => {
    if (!isTrustedIpcSender(event)) return { ok: false };
    return getDiscordRpc().clear();
  });

  ipcMain.handle("muchi:discord-set-enabled", (event, enabled) => {
    if (!isTrustedIpcSender(event)) return { enabled: false, connected: false, state: "off", label: "Off" };
    return getDiscordRpc().setEnabled(Boolean(enabled));
  });

  ipcMain.handle("muchi:discord-status", (event) => {
    if (!isTrustedIpcSender(event)) return { enabled: false, connected: false, state: "off", label: "Off" };
    return getDiscordRpc().getStatus();
  });

  ipcMain.on("muchi:auth-listener-ready", () => {
    rendererAuthReady = true;
    if (pendingAuthCallbackUrl) {
      const next = pendingAuthCallbackUrl;
      pendingAuthCallbackUrl = "";
      dispatchAuthCallback(next);
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    setupSessionHardening();

    const publicDir = resolvePublicDir();
    if (!fs.existsSync(path.join(publicDir, "index.html"))) {
      throw new Error(`Desktop web assets not found at ${publicDir}`);
    }

    const serverModule = await loadServerModule();
    if (!serverModule || typeof serverModule.startMuchiServer !== "function") {
      throw new Error("Loaded server module does not export startMuchiServer()");
    }

    serverHandle = await serverModule.startMuchiServer({
      host: "127.0.0.1",
      port: 0,
      userDataDir: getUserDataDir(),
      publicDir,
    });
    localOrigin = `http://127.0.0.1:${serverHandle.port}`;
    bootstrapCompleted = true;

    createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0 && localOrigin) {
        createMainWindow();
      }
    });
  }).catch((err) => {
    writeDesktopLog("FATAL", "Muchi desktop bootstrap failed", err);
    showFatalStartupError("Muchi Startup Error", formatErr(err));
    app.exit(1);
  });

  app.on("before-quit", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    isQuitting = true;

    const cleanupTimer = setTimeout(() => {
      app.exit(0);
    }, 1500);

    const tasks = [];
    if (discordRpc) {
      const rpc = discordRpc;
      discordRpc = null;
      tasks.push(rpc.destroy().catch(() => {}));
    }
    if (serverHandle) {
      try {
        if (serverHandle.server && typeof serverHandle.server.closeAllConnections === "function") {
          serverHandle.server.closeAllConnections();
        }
      } catch {}
      if (typeof serverHandle.close === "function") {
        tasks.push(serverHandle.close().catch(() => {}));
      }
      serverHandle = null;
    }

    if (session.defaultSession && typeof session.defaultSession.clearCache === "function") {
      tasks.push(session.defaultSession.clearCache().catch(() => {}));
    }

    Promise.allSettled(tasks).finally(() => {
      clearTimeout(cleanupTimer);
      app.quit();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
