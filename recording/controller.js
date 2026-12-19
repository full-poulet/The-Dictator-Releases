const { dialog, globalShortcut, systemPreferences } = require("electron");
const { createControlListener } = require("./controlTap");
const { lstat } = require("node:fs/promises");
const { openFolder, saveAudio, copyRecording } = require("./files");
const { createVideoSession } = require("./video");

// Coordinate the tray, global shortcuts and the two windows that own media streams.
function createRecordingController({ captureTarget, pasteFile, send, draw, refreshTray, resolveHook, getDestinations, localTranscriber }) {
  let mode = "";
  let startedAt = 0;
  let pausedAt = 0;
  let output;
  let video = null;
  let savingFile = null;
  let activeAudio;
  let microphoneBusy = false;
  let controlAvailable = null;
  let confirmKey = "";
  let confirmTimer = null;
  let lastEscape = 0;
  let pending = "";
  let targetPidPromise = null;
  let deliveryTarget = null;
  let lastFile;
  let fileId = 0;
  const listen = createControlListener(resolveHook, switchToFile, ready => {
    if (mode !== "dictation") return;
    controlAvailable = ready;
    overlay({ visible: true, phase: "listening" });
  });

  // macOS uses the same Accessibility permission for the Control tap and automatic paste.
  function needsAccessibility() {
    return process.platform === "darwin" && !systemPreferences.isTrustedAccessibilityClient(false);
  }

  // The overlay timer survives a switch from text to audio or a cancelled discard prompt.
  function overlay(state) {
    if (confirmKey && state.phase === "listening") return;
    draw({ ...state, mode, output, startedAt, pausedAt, controlAvailable });
  }

  // Cancel the temporary global Return binding as soon as the prompt disappears.
  function clearPrompt(resume = false) {
    clearTimeout(confirmTimer);
    if (confirmKey) globalShortcut.unregister(confirmKey);
    confirmKey = "";
    if (resume && mode) overlay({ visible: true, phase: "listening" });
  }

  // The renderer keeps the original recorder and redirects the whole take on stop.
  function switchToFile() {
    if (mode === "dictation" && !confirmKey) send("shortcut-audio-file");
  }

  // Video has its own controls. Leave Escape and Return for the app being filmed.
  function setMode(next) {
    pending = "";
    if (mode === next) return;
    if (mode === "dictation") listen(false);
    controlAvailable = null;
    clearPrompt();
    mode = next;
    if (!mode) pausedAt = 0;
    if (mode && mode !== "video") {
      if (!startedAt) {
        startedAt = Date.now();
        globalShortcut.register("Escape", askToDiscard);
      }
      if (mode === "dictation") {
        if (needsAccessibility()) controlAvailable = false;
        else listen(true);
      }
      overlay({ visible: true, phase: "listening", level: 0 });
    } else if (startedAt) {
      startedAt = 0;
      lastEscape = 0;
      globalShortcut.unregister("Escape");
    }

    refreshTray();
  }

  // All controls ask for a specific state so a second click cannot undo a pending pause.
  function setPaused(paused) {
    if (!mode || typeof paused !== "boolean" || paused === Boolean(pausedAt)) return;
    if (video && !video.setPaused(paused)) return;
    const now = Date.now();
    if (!paused && startedAt) startedAt += now - pausedAt;
    pausedAt = paused ? now : 0;
    send("recording-paused", paused);
    if (!video) overlay({ visible: true, phase: "listening", level: 0 });
    refreshTray();
  }

  // A second Escape or a timeout resumes recording. Only Return actually discards it.
  function askToDiscard() {
    const now = Date.now();
    if (!mode || now - lastEscape < 220) return;
    lastEscape = now;
    if (confirmKey) return clearPrompt(true);
    for (const key of ["Return", "Enter"]) {
      if (globalShortcut.register(key, () => {
        if (!confirmKey) return;
        clearPrompt();
        send("shortcut-cancel-dictation");
        overlay({ visible: false, phase: "idle", level: 0 });
      })) {
        confirmKey = key;
        overlay({ visible: true, phase: "cancel_confirm", level: 0.12 });
        confirmTimer = setTimeout(() => clearPrompt(true), 3500);
        break;
      }
    }
  }

  // Start the microphone immediately and capture the frontmost app PID in parallel
  // so a slow foreground lookup cannot delay microphone capture.
  function toggle(requested = "dictation", fromStudio = false) {
    if (video) {
      video.stop(false);
      return;
    }
    if (mode || pending) {
      clearPrompt();
      send("shortcut-toggle-recording", { isRecording: false, mode: mode || pending });
      return;
    }

    targetPidPromise = fromStudio || requested === "audio" ? null
      : captureTarget().then(pid => validTarget(pid) ? pid : null).catch(() => null);
    pending = requested;

    if (!send("shortcut-toggle-recording", { isRecording: true, mode: requested })) {
      pending = "";
      targetPidPromise = null;
    }
  }

  // Never send a paste to Studio or turn an unknown target into a paste to the active app.
  function validTarget(pid) {
    return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff && pid !== process.pid;
  }

  // Only the original Stop may paste. Later copies use a token for this exact finished file.
  async function deliver(saved, paste) {
    if (saved.cancelled) return saved;
    const { file, ...result } = saved;
    lastFile = file;
    result.fileId = ++fileId;
    try {
      await copyRecording(file, result.copyPath);
      result.copied = true;
    } catch {
      result.copied = false;
    }
    const target = paste && result.copied && !result.interrupted ? deliveryTarget : null;
    const targetPid = await target;
    if (target && target === deliveryTarget && validTarget(targetPid)) {
      try {
        if (needsAccessibility()) return { ...result, pasted: false, needsAccessibility: true };
        await pasteFile(targetPid, file, result.copyPath);
        result.pasted = true;
      } catch {
        // The destination closed or denied access. Leave the selected format on the clipboard.
        result.pasted = false;
      }
    }
    return result;
  }

  // Scope recording commands to the trusted settings window, never an overlay or a preview.
  function attach(window) {
    const contents = window.webContents;
    const ipc = contents.ipc;
    // The settings window asks once at start, so a later shortcut cannot redirect this take.
    ipc.handle("recording-target", () => targetPidPromise);
    ipc.on("microphone-busy", (_event, busy, local, starting) => {
      // Copying audio after a transcript reuses this take's settings and never re-arms paste.
      microphoneBusy = busy;
      if (starting) activeAudio = getDestinations().audio;
      deliveryTarget = starting && pending === "dictation" ? targetPidPromise : null;
      contents.setBackgroundThrottling(!busy);
      if (busy && local) {
        // A missing model should not block recording. Transcription reports the actual error.
        localTranscriber.warmup(local).catch(() => {});
      }
    });
    const visibility = () => {
      if (!contents.isLoading()) contents.send("window-visibility", window.isVisible());
    };
    contents.on("did-finish-load", visibility);
    window.on("show", visibility);
    window.on("hide", visibility);
    ipc.on("sync-recording-state", (_event, active, name, selection) => {
      output = selection;
      if (!video) setMode(active ? name : "");
    });
    ipc.on("set-overlay-state", (_event, state) => {
      if (!video) overlay(state);
    });
    ipc.handle("copy-recording", async (_event, id, output) => {
      const file = lastFile;
      if (!file || id !== fileId || !["path", "file"].includes(output) ||
          !await lstat(file).then(stat => stat.isFile(), () => false) || file !== lastFile) {
        throw new Error("This recording is no longer available. Check the recordings folder.");
      }
      await copyRecording(file, output === "path");
    });
    ipc.handle("save-audio-file", async (_event, samples, output) => {
      if (savingFile) throw new Error("Already saving a recording.");
      const options = { ...(activeAudio || getDestinations().audio) };
      const dictation = output === "path" || output === "file";
      if (dictation) options.copyFile = output === "file";
      savingFile = saveAudio(samples, options).then(saved => deliver(saved, dictation));
      try {
        return await savingFile;
      } finally {
        savingFile = null;
      }
    });
    ipc.handle("open-recordings", (_event, kind) => {
      const destination = getDestinations()[kind === "audio" ? "audio" : "video"];
      return openFolder(destination.folder);
    });
    ipc.on("toggle-video", () => void toggle("video", true));
    ipc.on("pause-recording", (_event, paused) => setPaused(paused));
    ipc.handle("record-video", async (_event, microphone) => {
      if (pending !== "video" || savingFile) throw new Error("Another recording is in progress.");
      try {
        deliveryTarget = targetPidPromise;
        video = createVideoSession(microphone, () => {
          setMode("video");
          contents.send("video-started");
        }, getDestinations().video, deliveryTarget, setPaused);
        savingFile = video.done.then(saved => deliver(saved, true));
        refreshTray();
        return await savingFile;
      } finally {
        savingFile = null;
        deliveryTarget = null;
        video = null;
        setMode("");
        refreshTray();
      }
    });

    // A crashed or reloaded window cannot acknowledge a start or release its shortcuts.
    function reset() {
      targetPidPromise = deliveryTarget = null;
      lastFile = null;
      activeAudio = null;
      microphoneBusy = false;
      if (!contents.isDestroyed()) contents.setBackgroundThrottling(true);
      video?.stop(false);
      setMode("");
      overlay({ visible: false, phase: "idle", level: 0 });
    }
    contents.on("render-process-gone", reset);
    contents.on("did-start-navigation", event => {
      if (event.isMainFrame && !event.isSameDocument && contents.getURL()) reset();
    });
    contents.once("destroyed", reset);
  }

  // A confirmation left open after a shortcut stop must never discard the next recording.
  async function discardVideo() {
    const current = video;
    const { response } = await dialog.showMessageBox({
      type: "warning", message: "Discard this screen recording?",
      detail: "The video will not be saved or copied.",
      buttons: ["Keep Recording", "Discard"], defaultId: 0, cancelId: 0, noLink: true
    });
    if (response === 1) current.stop(true);
  }

  // Always expose a mouse-only stop, and an alternative when macOS denies keyboard access.
  function menuItems() {
    // A shortcut may have stopped this take while its menu was still open.
    const take = video || startedAt;
    const item = (label, action) => ({
      label, click: () => { if ((video || startedAt) === take) void action(); }
    });
    if (mode || video) {
      const label = video ? (mode ? "Stop Screen Recording" : "Cancel Screen Selection")
        : mode === "audio" ? "Stop Voice Note" : "Stop Dictation";
      const items = [item(label, toggle)];
      const paused = Boolean(pausedAt);
      if (mode) items.push(item(paused ? "Resume Recording" : "Pause Recording", () => setPaused(!paused)));
      if (mode === "video") {
        items.push(item("Show Recording Controls", () => video.showControls()));
        items.push(item("Discard Screen Recording…", discardVideo));
      }
      if (mode === "dictation") items.push(item("Switch to Voice Note", switchToFile));
      return items;
    }
    return [
      item("Start Dictation", toggle),
      item("Voice Note", () => toggle("audio")),
      item("Record Screen…", () => toggle("video")),
      item("Start Email Dictation", () => toggle("email")),
      item("Ask AI", () => toggle("general"))
    ];
  }

  // Quit once the final encode and clipboard write have both finished, without auto-pasting.
  function beforeQuit(event, quit) {
    deliveryTarget = null;
    if (!savingFile) return setMode("");
    event.preventDefault();
    video?.stop(false);
    savingFile.then(quit, quit);
  }

  return { toggle, attach, menuItems, beforeQuit, setPaused, isPaused: () => Boolean(pausedAt),
    isBusy: () => Boolean(pending || mode || microphoneBusy || video || savingFile),
    isRecordingVideo: () => mode === "video" };
}

module.exports = { createRecordingController };
