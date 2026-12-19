const { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, screen, Tray } = require(
  "electron"
);
const { shell } = require("electron");
const { createUpdates } = require("./updates");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { loadConfig, getDestinations, registerPreferences } = require("../recording/preferences");
const { registerTranscription } = require("../recording/transcription");
const { createShortcuts, modes } = require("../recording/shortcuts");
const { createRecordingController } = require("../recording/controller");
const { temporaryText, copyText } = require("../recording/files");
const { createOverlay } = require("../recording/overlayWindow");
const uiDir = path.join(__dirname, "..", "ui");
const overlay = createOverlay(uiDir, sendToSettingsWindow, paused => recordings.setPaused(paused));
const localTranscriber = registerTranscription({
  appDir: __dirname, loadConfig
});
const recordings = createRecordingController({
  getDestinations,
  captureTarget: captureShortcutTargetPid,
  pasteFile: sendPasteShortcut,
  send: sendToSettingsWindow,
  draw: overlay.draw,
  refreshTray: refreshTrayMenu,
  resolveHook: () => require.resolve("uiohook-napi"),
  localTranscriber
});
const shortcuts = createShortcuts(globalShortcut, recordings.toggle);

// Max wait for the "which app is in front?" lookup when a dictation starts. PowerShell plus its
// Add-Type compile can take a few seconds cold; it must never block the shortcut for good.
const TARGET_CAPTURE_TIMEOUT_MS = 3000;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

if (process.platform === "win32") {
  try {
    // Ensures notifications/tray balloons and taskbar grouping use our app identity in dev runs too.
    app.setAppUserModelId("com.the.dictator.app");
  } catch {
    // best effort
  }
}

let mainWindow = null;
let fallbackWindow = null;
let tray = null;
let isQuitting = false;
const execFileAsync = promisify(execFile);
let fallbackTranscript = "";
let updateCheckTimer = null;
let updates;

function showTrayBalloon(title, content) {
  if (process.platform !== "win32") {
    return;
  }
  if (!tray || tray.isDestroyed()) {
    return;
  }
  try {
    tray.displayBalloon({ title, content });
  } catch {
    // best effort (balloons can fail depending on OS/app identity)
  }
}

// Only the packaged x64 build subscribes to the Windows release channel.
function initializeAutoUpdater() {
  if (!app.isPackaged || process.platform !== "win32" || process.arch !== "x64") return;
  updates = createUpdates(require("electron-updater").autoUpdater, status => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("updater-status", status);
    if (status.state === "ready") showTrayBalloon("The Dictator", status.message);
    if (status.state !== "downloading") refreshTrayMenu();
  });
  void updates.check();
  updateCheckTimer = setInterval(updates.check, UPDATE_CHECK_INTERVAL_MS);
}

// The login item starts the app with --hidden: tray icon only, no settings window.
const LOGIN_ITEM_ARGS = ["--hidden"];

function applyStartOnLogin(enabled) {
  if (process.platform !== "win32") {
    return;
  }

  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      args: LOGIN_ITEM_ARGS
    });
  } catch {
    // best effort
  }
}

function readStartOnLoginState() {
  if (process.platform !== "win32") {
    return false;
  }

  try {
    const settings = app.getLoginItemSettings({ args: LOGIN_ITEM_ARGS });
    // executableWillLaunchAtLogin also covers an entry written by an older version without args.
    return Boolean(settings && (settings.openAtLogin || settings.executableWillLaunchAtLogin));
  } catch {
    return false;
  }
}

function wasLaunchedAtLogin() {
  return process.argv.includes("--hidden");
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

// Electron can't load SVG, so the icons are pre-rendered PNGs (scripts/generate_icon.py
// in the repo root). They must stay listed under build.files in package.json.
function createTrayIcon(recording = false) {
  return nativeImage.createFromPath(path.join(__dirname, "assets", recording ? "tray-recording.png" : "tray.png"));
}

function createWindowIcon() {
  return nativeImage.createFromPath(path.join(__dirname, "assets", "icon.png"));
}

function openMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }

  mainWindow.show();
  mainWindow.focus();
  refreshTrayMenu();
}

function buildTrayMenu() {
  const isVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  return Menu.buildFromTemplate([
    ...recordings.menuItems(),
    ...modes.map(({ mode }) => ({
      label: `${mode === "video" ? "Screen recording" : mode === "general" ? "Ask AI" : mode[0].toUpperCase() + mode.slice(1)} shortcut: ${shortcuts.active.get(mode) || "(not active)"}`,
      enabled: false
    })),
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
    ...(updates ? [{
      label: updates.status.state === "ready" ? "Review Update…" : "Check for Updates…",
      click: () => {
        openMainWindow();
        sendToSettingsWindow("show-updates");
        void updates.check();
      }
    }, { type: "separator" }] : []),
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
  tray.setImage(createTrayIcon(recording && !paused));
  tray.setToolTip(paused ? "Recording paused" : recording ? "Recording your screen. Click to stop." : "The Dictator");
  tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  if (tray && !tray.isDestroyed()) {
    return;
  }

  const trayIcon = createTrayIcon();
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

  fallbackWindow = new BrowserWindow(fallbackWindowOptions);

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

ipcMain.on("show-tray-balloon", (_event, payload) => {
  const safe = payload && typeof payload === "object" ? payload : {};
  const title = typeof safe.title === "string" && safe.title.trim() ? safe.title.trim().slice(0, 60) : "The Dictator";
  const content =
    typeof safe.content === "string" && safe.content.trim() ? safe.content.trim().slice(0, 220) : "";
  if (!content) {
    return;
  }
  showTrayBalloon(title, content);
});

function createWindow(startHidden = false) {
  const windowOptions = {
    show: !startHidden,
    width: 960,
    height: 710,
    useContentSize: true,
    minWidth: 760,
    minHeight: 560,
    autoHideMenuBar: true,
    icon: createWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true
    }
  };

  mainWindow = new BrowserWindow(windowOptions);

  recordings.attach(mainWindow);
  mainWindow.loadFile(path.join(uiDir, "index.html"));
  mainWindow.on("close", (event) => {
    if (isQuitting) {
      return;
    }

    event.preventDefault();
    mainWindow.hide();
    refreshTrayMenu();
  });
  mainWindow.on("show", () => {
    refreshTrayMenu();
  });
  mainWindow.on("hide", () => {
    refreshTrayMenu();
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
    overlay.destroy();
    refreshTrayMenu();
  });
}

// A missing target opens a copyable transcript instead of sending private text to another app.
async function captureShortcutTargetPid() {
  const script = `
$signature = @"
using System;
using System.Runtime.InteropServices;
public static class WinApi {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out int processId);
}
"@

try {
  Add-Type -TypeDefinition $signature -ErrorAction SilentlyContinue | Out-Null
} catch {
}

$handle = [WinApi]::GetForegroundWindow()
$foregroundPid = 0
[void][WinApi]::GetWindowThreadProcessId($handle, [ref]$foregroundPid)
Write-Output $foregroundPid
`;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { windowsHide: true, timeout: TARGET_CAPTURE_TIMEOUT_MS }
  );
  return Number(stdout) || null;
}

// Confirm the original foreground app and any prepared file before sending Ctrl+V.
async function sendPasteShortcut(requestedPid, file = "", copyPath = false) {
  const script = `
$requestedPid = ${requestedPid}

$signature = @"
using System;
using System.Runtime.InteropServices;
public static class WinApi {
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@

try {
  Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop | Out-Null
} catch {
  Write-Output "failed"
  exit 0
}

try {
  Add-Type -TypeDefinition $signature -ErrorAction SilentlyContinue | Out-Null
} catch {
}

try {
  $targetProcess = Get-Process -Id $requestedPid -ErrorAction Stop
  $targetHandle = $targetProcess.MainWindowHandle
  if ($targetHandle -ne 0) {
    # Only restore minimized windows. Doing this on a maximized window shrinks it.
    if ([WinApi]::IsIconic($targetHandle)) {
      [void][WinApi]::ShowWindowAsync($targetHandle, 9)
    }
    [void][WinApi]::SetForegroundWindow($targetHandle)
    Start-Sleep -Milliseconds 90
  }
  if ($env:DICTATOR_FILE) {
    if ($env:DICTATOR_PATH -eq "1") {
      if ([System.Windows.Forms.Clipboard]::GetText() -cne $env:DICTATOR_FILE) { throw "Clipboard changed." }
    } else {
      $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
      if ($files.Count -ne 1 -or $files[0] -cne $env:DICTATOR_FILE) { throw "Clipboard changed." }
    }
  }
  [uint32]$activePid = 0
  [void][WinApi]::GetWindowThreadProcessId([WinApi]::GetForegroundWindow(), [ref]$activePid)
  if ($activePid -ne $requestedPid) { throw "The original app is unavailable." }
  [System.Windows.Forms.SendKeys]::SendWait("^v")
  Write-Output "pasted"
} catch {
  Write-Output "failed"
}
`;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", script],
    { windowsHide: true, timeout: 5000, env: { ...process.env, DICTATOR_FILE: file, DICTATOR_PATH: copyPath ? "1" : "0" } }
  );
  if (stdout.trim() !== "pasted") throw new Error("Could not paste into the original app.");
}

// Restore temporary text immediately on failure, after the receiving app reads it on success.
async function pasteTextToActiveApp(text, requestedPid) {
  if (!text || !text.trim()) return { pasted: false, reason: "empty" };
  const restoreClipboard = await temporaryText(text);
  try {
    await sendPasteShortcut(requestedPid);
    setTimeout(() => restoreClipboard().catch(() => {}), 250);
    return { pasted: true };
  } catch {
    await restoreClipboard().catch(() => {});
    return { pasted: false, reason: "paste_failed" };
  }
}

registerPreferences({
  shortcuts, localTranscriber, applyStartOnLogin,
  refreshTray: refreshTrayMenu,
  systemSettings: () => ({
    appVersion: require("./package.json").version,
    startOnLogin: readStartOnLoginState(),
    updateStatus: updates?.status
  })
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

ipcMain.handle("open-microphone-settings", async () => {
  if (process.platform !== "win32") {
    return { opened: false };
  }

  try {
    await shell.openExternal("ms-settings:privacy-microphone");
    return { opened: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message || "Failed to open Microphone settings.");
  }
});

// The tray opens Preferences. Only an explicit click in Studio may restart the app.
ipcMain.handle("check-for-updates", ({ sender }) => {
  if (sender === mainWindow?.webContents) void updates?.check();
});

ipcMain.handle("quit-and-install-update", ({ sender }) => {
  if (sender !== mainWindow?.webContents || !updates) return false;
  return updates.install(recordings.isBusy());
});

app.whenReady().then(async () => {
  const settings = await loadConfig();
  applyStartOnLogin(settings.startOnLogin === true);
  initializeAutoUpdater();
  createTray();
  createWindow(wasLaunchedAtLogin());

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
});

app.on("second-instance", () => {
  openMainWindow();
});

app.on("before-quit", event => {
  recordings.beforeQuit(event, () => app.quit());
  isQuitting = true;
});

app.on("will-quit", () => {
  overlay.destroy();
  localTranscriber.dispose();
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
    updateCheckTimer = null;
  }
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
