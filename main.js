const { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, Notification, screen, systemPreferences, Tray } = require(
  "electron"
);
const { existsSync } = require("node:fs");
const fs = require("fs/promises");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { loadConfig, getDestinations, registerPreferences } = require("./recording/preferences");
const { registerTranscription } = require("./recording/transcription");
const { createShortcuts } = require("./recording/shortcuts");
const { createRecordingController } = require("./recording/controller");
const { temporaryText, copyText } = require("./recording/files");
const { loadMacNative } = require("./recording/nativeMac");
const { createOverlay } = require("./recording/overlayWindow");
const uiDir = path.join(__dirname, "ui");
const overlay = createOverlay(uiDir, sendToSettingsWindow, paused => recordings.setPaused(paused));
const localTranscriber = registerTranscription({
  appDir: __dirname, loadConfig, onLog: logRuntime
});
const recordings = createRecordingController({
  getDestinations,
  captureTarget: captureShortcutTargetPid,
  pasteFile: pasteRecording,
  send: sendToSettingsWindow,
  draw: overlay.draw,
  refreshTray: refreshTrayMenu,
  resolveHook: () => require.resolve("uiohook-napi"),
  localTranscriber
});
const shortcuts = createShortcuts(globalShortcut, recordings.toggle);

// Max wait for the "which app is in front?" lookup when a dictation starts (it must never block the shortcut).
const TARGET_CAPTURE_TIMEOUT_MS = 1500;
const IS_MACOS = process.platform === "darwin";
const RUNTIME_LOG_FILE = "main.log";
const ENABLE_SAFE_V8_MODE = process.env.THE_DICTATOR_SAFE_V8 === "1";

if (ENABLE_SAFE_V8_MODE) {
  app.commandLine.appendSwitch("js-flags", "--jitless");
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

installRuntimeErrorLogging();

let mainWindow = null;
let fallbackWindow = null;
let tray = null;
let idleTrayTitle = "";
let isQuitting = false;
const execFileAsync = promisify(execFile);
let fallbackTranscript = "";
let runtimeLogPath = "";
let runtimeLogWrite = Promise.resolve();

function stringifyLogPayload(payload) {
  if (payload instanceof Error) {
    const stack = typeof payload.stack === "string" ? payload.stack.trim() : "";
    const message = typeof payload.message === "string" ? payload.message.trim() : "";
    return stack || message;
  }

  if (payload === null || payload === undefined) {
    return "";
  }

  if (typeof payload === "string") {
    return payload.trim();
  }

  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

function resolveRuntimeLogPath() {
  if (runtimeLogPath) {
    return runtimeLogPath;
  }

  try {
    runtimeLogPath = path.join(app.getPath("userData"), "logs", RUNTIME_LOG_FILE);
  } catch {
    runtimeLogPath = path.join(process.cwd(), `the-dictator-${RUNTIME_LOG_FILE}`);
  }

  return runtimeLogPath;
}

function queueRuntimeLog(level, message, payload) {
  const normalizedLevel = level === "error" || level === "warn" ? level : "info";
  const detail = stringifyLogPayload(payload);
  const line = `${new Date().toISOString()} [${normalizedLevel.toUpperCase()}] ${message}${detail ? ` ${detail}` : ""}\n`;

  runtimeLogWrite = runtimeLogWrite
    .then(async () => {
      const filePath = resolveRuntimeLogPath();
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.appendFile(filePath, line, "utf8");
    })
    .catch((writeError) => {
      const detailMessage =
        writeError instanceof Error && writeError.message ? writeError.message : String(writeError || "unknown");
      console.error(`Failed to write runtime log: ${detailMessage}`);
    });

  return runtimeLogWrite;
}

function logRuntime(level, message, payload) {
  const detail = stringifyLogPayload(payload);
  if (level === "error") {
    console.error(`[main] ${message}${detail ? ` ${detail}` : ""}`);
  } else if (level === "warn") {
    console.warn(`[main] ${message}${detail ? ` ${detail}` : ""}`);
  } else {
    console.log(`[main] ${message}${detail ? ` ${detail}` : ""}`);
  }

  return queueRuntimeLog(level, message, payload);
}

function installRuntimeErrorLogging() {
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    const originLabel = typeof origin === "string" && origin.trim() ? origin.trim() : "unknown";
    void logRuntime("error", `uncaughtException:${originLabel}`, error);
  });

  process.on("unhandledRejection", (reason) => {
    void logRuntime("error", "unhandledRejection", reason);
  });

  app.on("render-process-gone", (_event, webContents, details) => {
    let url = "";
    if (webContents && typeof webContents.isDestroyed === "function" && !webContents.isDestroyed()) {
      url = typeof webContents.getURL === "function" ? webContents.getURL() : "";
    }

    void logRuntime("error", "render-process-gone", {
      reason: details && details.reason ? details.reason : "unknown",
      exitCode: details && Number.isFinite(details.exitCode) ? details.exitCode : null,
      url
    });
  });

  app.on("child-process-gone", (_event, details) => {
    void logRuntime("warn", "child-process-gone", details || {});
  });
}

// "Start at login" is handed to macOS (a login item). macOS is the source of truth for the
// checkbox, so a user who removes the item in System Settings is not overridden at the next start.
function applyStartOnLogin(enabled) {
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
  } catch (error) {
    void logRuntime("warn", "start-on-login-apply-failed", error);
  }
}

function readLoginItemState() {
  try {
    const settings = app.getLoginItemSettings();
    return {
      startOnLogin: Boolean(settings && settings.openAtLogin),
      startOnLoginStatus: settings && typeof settings.status === "string" ? settings.status : ""
    };
  } catch {
    return { startOnLogin: false, startOnLoginStatus: "" };
  }
}

// A launch at login opens hidden: menu-bar icon only, no settings window.
function wasLaunchedAtLogin() {
  if (process.argv.includes("--hidden")) {
    return true;
  }
  try {
    return Boolean(app.getLoginItemSettings().wasOpenedAtLogin);
  } catch {
    return false;
  }
}

// Sends a message to the settings window, creating it (and waiting for it to load) if needed.
function sendToSettingsWindow(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }

  const { webContents } = mainWindow;
  if (webContents.isLoading()) {
    webContents.once("did-finish-load", () => webContents.send(channel, payload));
  } else {
    webContents.send(channel, payload);
  }
  return true;
}

// Electron can't load SVG, so the menu-bar icon is a pre-rendered PNG (scripts/generate_icon.py).
// The "Template" file name makes macOS tint it for light/dark menu bars and pick the @2x file itself.
function createTrayIcon() {
  return nativeImage.createFromPath(path.join(__dirname, "assets", "trayTemplate.png"));
}

function resolveMacDockIconPath() {
  if (process.platform !== "darwin") {
    return null;
  }

  const candidatePaths = [
    path.join(process.resourcesPath, "icon.icns"),
    path.join(__dirname, "build", "icon.icns"),
    path.join(app.getAppPath(), "build", "icon.icns")
  ];

  for (const iconPath of candidatePaths) {
    if (existsSync(iconPath)) {
      return iconPath;
    }
  }

  return null;
}

function applyMacDockIcon() {
  if (process.platform !== "darwin" || !app.dock || typeof app.dock.setIcon !== "function") {
    return;
  }

  const iconPath = resolveMacDockIconPath();
  if (!iconPath) {
    return;
  }

  try {
    app.dock.setIcon(iconPath);
  } catch {
    // Ignore macOS runtime icon edge cases; fallback remains Info.plist icon.
  }
}

function openMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }

  mainWindow.show();
  mainWindow.focus();
  syncMacAppVisibility();
  refreshTrayMenu();
}

function syncMacAppVisibility() {
  if (process.platform !== "darwin") {
    return;
  }

  const hasVisibleMainWindow = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());

  if (typeof app.setActivationPolicy === "function") {
    try {
      app.setActivationPolicy(hasVisibleMainWindow ? "regular" : "accessory");
    } catch {
      // Ignore unsupported policy transitions on older/mac-specific runtime edge cases.
    }
  }

  if (app.dock) {
    if (hasVisibleMainWindow) {
      app.dock.show();
    } else {
      app.dock.hide();
    }
  }
}

function buildTrayMenu() {
  const isVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  return Menu.buildFromTemplate([
    ...recordings.menuItems(),
    {
      type: "separator"
    },
    {
      label: isVisible ? "Hide Studio" : "Open Studio",
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) {
          openMainWindow();
          return;
        }
        mainWindow.hide();
        refreshTrayMenu();
      }
    },
    {
      type: "separator"
    },
    {
      label: "Quit The Dictator",
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) {
    return;
  }
  const recording = recordings.isRecordingVideo();
  const paused = recordings.isPaused();
  if (process.platform === "darwin") tray.setTitle(paused ? "Ⅱ" : recording ? "REC" : idleTrayTitle);
  tray.setToolTip(paused ? "Recording paused" : recording ? "Recording your screen. Click to stop." : "The Dictator");
  tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  if (tray && !tray.isDestroyed()) {
    return;
  }

  const trayIcon = createTrayIcon();
  idleTrayTitle = trayIcon.isEmpty() ? "●" : "";
  tray = new Tray(trayIcon);
  tray.on("click", () => {
    tray.popUpContextMenu(buildTrayMenu());
  });
  tray.on("right-click", () => {
    tray.popUpContextMenu(buildTrayMenu());
  });
  refreshTrayMenu();
}

function positionFallbackWindow() {
  if (!fallbackWindow || fallbackWindow.isDestroyed()) {
    return;
  }

  const cursorPoint = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint);
  const area = display.workArea;
  const bounds = fallbackWindow.getBounds();
  const x = Math.round(area.x + 26);
  // Leave room for the copy choices directly beneath the transcript.
  const y = Math.max(area.y, Math.round(area.y + area.height - bounds.height - 152));
  fallbackWindow.setPosition(x, y, false);
}

function createFallbackWindow() {
  if (fallbackWindow && !fallbackWindow.isDestroyed()) {
    return fallbackWindow;
  }

  const fallbackWindowOptions = {
    width: 470,
    height: 300,
    useContentSize: true,
    minWidth: 380,
    minHeight: 230,
    autoHideMenuBar: true,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(uiDir, "fallbackPreload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  };

  if (process.platform === "darwin") {
    fallbackWindowOptions.titleBarStyle = "hidden";
  }

  fallbackWindow = new BrowserWindow(fallbackWindowOptions);

  if (process.platform === "darwin") {
    fallbackWindow.setAlwaysOnTop(true, "floating", 1);
    fallbackWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    fallbackWindow.setHiddenInMissionControl(false);
    fallbackWindow.setWindowButtonVisibility(false);
  }

  fallbackWindow.loadFile(path.join(uiDir, "fallback.html"));
  fallbackWindow.on("closed", () => {
    fallbackWindow = null;
    fallbackTranscript = "";
  });
  fallbackWindow.webContents.on("did-finish-load", () => {
    fallbackWindow.webContents.send("fallback-transcript-updated", { text: fallbackTranscript });
  });

  return fallbackWindow;
}

function showFallbackTranscript(text) {
  const transcript = typeof text === "string" ? text.trim() : "";
  if (!transcript) {
    return { shown: false, reason: "empty" };
  }

  fallbackTranscript = fallbackTranscript ? `${fallbackTranscript}\n\n${transcript}` : transcript;
  const windowRef = createFallbackWindow();
  if (!windowRef || windowRef.isDestroyed()) {
    return { shown: false, reason: "window_unavailable" };
  }

  positionFallbackWindow();
  windowRef.show();
  windowRef.focus();
  windowRef.webContents.send("fallback-transcript-updated", { text: fallbackTranscript });
  return { shown: true };
}

// Keep the settings window available for recording commands, even when hidden.
function createWindow(startHidden = false) {
  const windowOptions = {
    show: !startHidden,
    width: 960,
    height: 710,
    useContentSize: true,
    minWidth: 760,
    minHeight: 560,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true
    }
  };

  if (process.platform === "darwin") {
    windowOptions.titleBarStyle = "hiddenInset";
  }

  mainWindow = new BrowserWindow(windowOptions);

  recordings.attach(mainWindow);
  mainWindow.loadFile(path.join(uiDir, "index.html"));
  mainWindow.on("close", (event) => {
    if (isQuitting) {
      return;
    }

    event.preventDefault();
    mainWindow.hide();
    syncMacAppVisibility();
    refreshTrayMenu();
  });
  mainWindow.on("show", () => {
    syncMacAppVisibility();
    refreshTrayMenu();
  });
  mainWindow.on("hide", () => {
    syncMacAppVisibility();
    refreshTrayMenu();
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
    syncMacAppVisibility();
    overlay.destroy();
    refreshTrayMenu();
  });
}

async function checkAccessibilityPermission() {
  if (!IS_MACOS) {
    return {
      supported: false,
      granted: true
    };
  }

  if (typeof systemPreferences?.isTrustedAccessibilityClient === "function") {
    try {
      return {
        supported: true,
        granted: systemPreferences.isTrustedAccessibilityClient(false)
      };
    } catch {
      // Fall through to the osascript check.
    }
  }

  const script = `ObjC.import('ApplicationServices'); $.AXIsProcessTrusted() ? 'true' : 'false'`;
  try {
    const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", script]);
    return {
      supported: true,
      granted: String(stdout).trim() === "true"
    };
  } catch {
    return {
      supported: true,
      granted: false
    };
  }
}

// Open the requested privacy panel only after an explicit click in Preferences.
async function openPrivacySettings(panel) {
  if (!IS_MACOS) {
    return { opened: false };
  }

  if (panel === "Accessibility" && typeof systemPreferences?.isTrustedAccessibilityClient === "function") {
    try {
      systemPreferences.isTrustedAccessibilityClient(true);
    } catch {
      // Ignore and continue to the settings pane.
    }
  }

  try {
    await execFileAsync("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_" + panel]);
    return { opened: true };
  } catch {
    await execFileAsync("open", ["/System/Library/PreferencePanes/Security.prefPane"]);
    return { opened: true };
  }
}

function showAccessibilityFailureNotification() {
  if (!Notification || typeof Notification.isSupported !== "function" || !Notification.isSupported()) {
    return { shown: false };
  }

  const notification = new Notification({
    title: "Accessibility Permission Required",
    body: "The Dictator could not paste into the active app. Enable Accessibility access for The Dictator in System Settings."
  });
  notification.show();
  return { shown: true };
}

// Capture only the foreground process ID. Keep script fallback for source builds without the addon.
async function captureShortcutTargetPid() {
  if (!IS_MACOS) return null;
  const pid = loadMacNative()?.getFrontmostPid();
  if (pid > 0) return pid;
  const script = "ObjC.import('AppKit'); Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier)";
  const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], {
    timeout: TARGET_CAPTURE_TIMEOUT_MS
  });
  return Number(stdout) || null;
}

// Source builds use the same CoreGraphics paste shortcut after confirming the active app.
const PASTE_KEYSTROKE_JXA = `
ObjC.import('Cocoa');
function run(argv) {
  const pid = Number(argv[0]);
  const target = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!target || target.isNil()) throw Error("The original app closed.");
  if (!target.active) {
    target.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
    delay(0.08);
  }

  const V_KEY_CODE = 9;
  const CMD_FLAG = 1 << 20; // kCGEventFlagMaskCommand
  const HID_TAP = 0; // kCGHIDEventTap
  const keyDown = $.CGEventCreateKeyboardEvent($(), V_KEY_CODE, true);
  const keyUp = $.CGEventCreateKeyboardEvent($(), V_KEY_CODE, false);
  $.CGEventSetFlags(keyDown, CMD_FLAG);
  $.CGEventSetFlags(keyUp, CMD_FLAG);
  if (Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier) !== pid) {
    throw Error("The original app is unavailable.");
  }
  $.CGEventPost(HID_TAP, keyDown);
  delay(0.01);
  $.CGEventPost(HID_TAP, keyUp);
  return 'pasted_keystroke';
}
`;

// Last resort for a source build where the CoreGraphics script failed.
function buildPasteFallbackScript(pid) {
  return `tell application "System Events"
  set frontmost of (first application process whose unix id is ${pid}) to true
  delay 0.18
  if (unix id of first application process whose frontmost is true) is not ${pid} then error "Original app unavailable"
  keystroke "v" using command down
end tell`;
}

function isAccessibilityErrorDetail(detail) {
  const lower = String(detail || "").toLowerCase();
  return lower.includes("not authorized") || lower.includes("assistive access") || lower.includes("accessibility");
}

function execErrorDetail(error) {
  if (!error || typeof error !== "object") {
    return String(error || "");
  }
  const stderr = "stderr" in error && error.stderr ? String(error.stderr) : "";
  const message = "message" in error && error.message ? String(error.message) : "";
  return stderr || message;
}

// Only source builds without the native module need the script fallbacks.
async function sendPasteShortcut(pid) {
  const native = loadMacNative();
  if (native) {
    await native.pasteToPid(pid);
    return;
  }

  try {
    await execFileAsync("osascript", ["-l", "JavaScript", "-e", PASTE_KEYSTROKE_JXA, String(pid)]);
    void logRuntime("info", "paste-attempt", { requestedPid: pid, result: "pasted_keystroke_cgevent" });
    return;
  } catch (cgEventError) {
    const cgEventDetail = execErrorDetail(cgEventError);
    if (isAccessibilityErrorDetail(cgEventDetail)) {
      throw cgEventError;
    }
    void logRuntime("warn", "paste-cgevent-failed", { requestedPid: pid, details: cgEventDetail });
  }

  await execFileAsync("osascript", ["-e", buildPasteFallbackScript(pid)]);
  void logRuntime("info", "paste-attempt", { requestedPid: pid, result: "pasted_keystroke_system_events" });
}

// File delivery keeps the chosen path or attachment on the clipboard for another paste.
async function pasteRecording(pid, file, copyPath) {
  const native = loadMacNative();
  if (!native) throw new Error("Automatic paste unavailable.");
  await native.pasteToPid(pid, { file, copyPath });
}

// Keep the previous clipboard intact after pasting the finished dictation.
async function pasteTextToActiveApp(text, pid) {
  if (!text || !text.trim()) {
    return { pasted: false, reason: "empty" };
  }

  if (!IS_MACOS) {
    return { pasted: false, reason: "unsupported" };
  }

  const accessibilityStatus = await checkAccessibilityPermission();
  if (accessibilityStatus.supported && !accessibilityStatus.granted) {
    throw new Error(
      "Could not paste into the active app. Grant Accessibility access for The Dictator in System Settings."
    );
  }

  const restoreClipboard = await temporaryText(text);

  try {
    await sendPasteShortcut(pid);
    setTimeout(() => restoreClipboard().catch(() => {}), 900);
    return { pasted: true };
  } catch (error) {
    // Finish restoring before the floating transcript can accept a new Copy.
    await restoreClipboard().catch(() => {});
    const details = execErrorDetail(error);
    void logRuntime("warn", "paste-attempt-failed", { requestedPid: pid, details });
    if (isAccessibilityErrorDetail(details)) {
      throw new Error(
        "Could not paste into the active app. Grant Accessibility access for The Dictator in System Settings."
      );
    }
    return { pasted: false, reason: "paste_failed" };
  }
}

registerPreferences({
  shortcuts, localTranscriber, applyStartOnLogin,
  systemSettings: () => ({ appVersion: require("./package.json").version, ...readLoginItemState() })
});

ipcMain.handle("paste-text-to-active-app", async (_event, payload) => {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const text = typeof safePayload.text === "string" ? safePayload.text : "";
  const targetPid = Number(safePayload.targetPid);
  if (!Number.isInteger(targetPid) || targetPid <= 0 || targetPid > 0x7fffffff || targetPid === process.pid) {
    return { pasted: false, reason: "no_target" };
  }
  return pasteTextToActiveApp(text, targetPid);
});

ipcMain.handle("show-fallback-transcript", async (_event, payload) => {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const text = typeof safePayload.text === "string" ? safePayload.text : "";
  return showFallbackTranscript(text);
});

ipcMain.handle("get-fallback-transcript", async () => {
  return { text: fallbackTranscript };
});

ipcMain.handle("copy-fallback-transcript", async (_event, payload) => {
  const safePayload = payload && typeof payload === "object" ? payload : {};
  const text = typeof safePayload.text === "string" ? safePayload.text : "";
  if (!text.trim()) {
    return { copied: false };
  }
  await copyText(text);
  return { copied: true };
});

ipcMain.on("close-fallback-window", () => {
  if (fallbackWindow && !fallbackWindow.isDestroyed()) {
    fallbackWindow.close();
  }
});

ipcMain.handle("check-accessibility-permission", async () => {
  return checkAccessibilityPermission();
});

ipcMain.handle("open-accessibility-settings", () => openPrivacySettings("Accessibility"));
ipcMain.handle("open-microphone-settings", () => openPrivacySettings("Microphone"));

ipcMain.handle("show-accessibility-failure-notification", async () => {
  return showAccessibilityFailureNotification();
});

app.whenReady().then(async () => {
  void logRuntime("info", "app-ready", {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    safeV8Mode: ENABLE_SAFE_V8_MODE,
    logPath: resolveRuntimeLogPath()
  });

  if (ENABLE_SAFE_V8_MODE) {
    void logRuntime("warn", "safe-v8-mode-enabled", { jsFlags: "--jitless" });
  }

  if (!IS_MACOS) {
    void logRuntime("error", `The Dictator only supports macOS. Current platform: ${process.platform}`);
    app.quit();
    return;
  }

  const settings = await loadConfig();
  applyMacDockIcon();
  const startHidden = wasLaunchedAtLogin();
  void logRuntime("info", "startup-window", { hidden: startHidden });
  createTray();
  createWindow(startHidden);
  syncMacAppVisibility();

  shortcuts.start(settings);
  refreshTrayMenu();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 || !mainWindow) {
      createWindow();
      refreshTrayMenu();
      return;
    }
    openMainWindow();
  });
}).catch((error) => {
  void logRuntime("error", "app-startup-failed", error);
});

app.on("second-instance", () => {
  void logRuntime("info", "second-instance-open-main-window");
  openMainWindow();
});

app.on("before-quit", event => {
  recordings.beforeQuit(event, () => app.quit());
  void logRuntime("info", "before-quit");
  isQuitting = true;
});

app.on("will-quit", () => {
  void logRuntime("info", "will-quit");
  overlay.destroy();
  localTranscriber.dispose();
  globalShortcut.unregisterAll();
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  if (fallbackWindow && !fallbackWindow.isDestroyed()) {
    fallbackWindow.destroy();
  }
});

app.on("window-all-closed", () => {
  if (fallbackWindow && !fallbackWindow.isDestroyed()) {
    fallbackWindow.destroy();
  }
});
