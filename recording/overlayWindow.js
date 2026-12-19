const { BrowserWindow, screen } = require("electron");
const path = require("node:path");

const size = { width: 386, height: 212 };
const listeningSize = { width: 352, height: 64 };
const menuSize = { width: 352, height: 108 };
const phases = ["listening", "transcribing", "saving", "copied", "error", "cancel_confirm"];

// Start the helper only when there is something to show. Keep it warm between nearby takes.
function createOverlay(uiDir, send, setPaused) {
  let window;
  let state = { visible: false };
  let idle;

  // Retain the latest state during startup. A quick stop may arrive before the first paint.
  function open() {
    const win = new BrowserWindow({
      ...size, show: false, acceptFirstMouse: true, focusable: false, frame: false, transparent: true, hasShadow: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, webPreferences: { preload: path.join(uiDir, "overlayPreload.js") }
    });
    if (process.platform !== "win32") {
      // Set this before the window level so macOS keeps the overlay above full-screen apps.
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    win.setAlwaysOnTop(true, "screen-saver", 1);
    win.setIgnoreMouseEvents(true);
    win.webContents.ipc.on("overlay-pause", (_, start, paused) => {
      if (state.visible && state.phase === "listening" && start === state.startedAt) setPaused(paused);
    });
    win.webContents.ipc.on("overlay-copy", (_, request) => {
      if (state.visible && state.choices && request?.id === state.choices.id && !state.choices.busy &&
          ["text", "file", "path"].includes(request.output)) send("copy-result", request);
    });
    win.webContents.ipc.on("overlay-hide", () => {
      if (state.choices) draw({ visible: false });
    });
    win.webContents.on("did-finish-load", () => win.webContents.send("overlay-state", state));
    win.once("closed", () => { window = null; });
    win.loadFile(path.join(uiDir, "overlay.html"));
    return win;
  }

  function destroy() {
    clearTimeout(idle);
    window?.destroy();
    state = { visible: false };
  }

  // Resize only when the kind of panel changes. Keep a live take on its original display.
  function draw(next) {
    const visible = next.visible === true;
    if (!visible && !state.visible) return;
    const choices = visible && next.phase === "copied" ? next.choices : null;
    const listening = next.phase === "listening";
    if (visible && (!state.visible || !window || Boolean(choices) !== Boolean(state.choices) ||
        listening !== (state.phase === "listening"))) {
      clearTimeout(idle);
      window ??= open();
      // Windows can mark this non-activating panel as background even while it is visible.
      window.webContents.setBackgroundThrottling(!listening);
      const area = (state.visible ? screen.getDisplayMatching(window.getBounds())
        : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea;
      const bounds = choices ? menuSize : listening ? listeningSize : size;
      const interactive = Boolean(choices || listening);
      window.setIgnoreMouseEvents(!interactive);
      window.setBounds({ ...bounds, x: area.x + (interactive ? 26 : 6), y: area.y + area.height - bounds.height - (interactive ? 28 : 8) });
      window.showInactive();
    } else if (!visible) {
      window?.webContents.setBackgroundThrottling(true);
      window?.hide();
      idle = setTimeout(destroy, 60000);
    }
    state = {
      visible, choices, output: next.output, mode: next.mode, startedAt: next.startedAt, pausedAt: next.pausedAt,
      controlAvailable: next.controlAvailable,
      level: Math.min(1, Math.max(0, Number(next.level) || 0)),
      phase: phases.includes(next.phase) ? next.phase : "idle",
      message: typeof next.message === "string" ? next.message.trim().slice(0, 140) : ""
    };
    if (window && !window.webContents.isLoading()) window.webContents.send("overlay-state", state);
  }

  return { draw, destroy };
}

module.exports = { createOverlay };
