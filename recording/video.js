const path = require("node:path");
const { BrowserWindow, desktopCapturer, screen, shell, systemPreferences } = require("electron");
const { openRecording } = require("./files");
const { focusedDisplay, positionWindow } = require("./display");
const { loadMacNative } = require("./nativeMac");

/** A fresh picker owns all tracks for one video, including during a partial start.
 * @param {string} microphone
 * @param {() => void} onStarted
 * @param {{folder: string, copyFile: boolean}} settings
 * @param {Promise<number|null>|null} target
 * @param {(paused: boolean) => void} requestPause
 */
function createVideoSession(microphone, onStarted, settings, target, requestPause) {
  const initialDisplay = focusedDisplay();
  const picker = new BrowserWindow({
    width: 640, height: screen.getAllDisplays().length > 2 ? 606 : 464,
    minWidth: 500, minHeight: 420, useContentSize: true,
    title: "Record screen", autoHideMenuBar: true, show: false, alwaysOnTop: true, acceptFirstMouse: true,
    fullscreenable: false, minimizable: false, maximizable: false, backgroundColor: "#f5f4f9",
    webPreferences: {
      preload: path.join(__dirname, "pickerPreload.js"),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: true
    }
  });
  if (process.platform === "darwin") {
    picker.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  const { webContents: contents } = picker;
  const { ipc, session } = contents;
  const result = Promise.withResolvers();
  const mac = process.platform === "darwin";
  const native = mac && parseInt(process.getSystemVersion(), 10) >= 13 ? loadMacNative() : null;
  /** @type {Electron.DesktopCapturerSource[]} */
  let choices = [];
  /** @type {Array<{source: Electron.DesktopCapturerSource, audio: boolean}>} */
  let grants = [];
  let capturedDisplays = [];
  let positioned = false;
  /** @type {ReturnType<typeof openRecording> | null} */
  let output = null;
  let healthTimer;
  let nativeActive = false;
  let running = false;
  let startedAt;
  let pausedAt = 0;
  let stoppedAt;
  let finished = false;

  // Protect this same window before capture starts so Electron can exclude it on macOS.
  picker.setContentProtection(true);
  async function showPicker() {
    // The picker must not take focus before the original foreground app has been identified.
    const display = await initialDisplay;
    await target;
    if (finished || running) return;
    grants = [];
    contents.setBackgroundThrottling(true);
    if (!positioned) {
      positionWindow(picker, screen.getDisplayMatching(display.bounds));
      positioned = true;
    }
    picker.show();
    picker.focus();
  }
  ipc.on("show-picker", showPicker);

  // Do not expose desktop capture to other web contents, or grant an unselected display.
  session.setDisplayMediaRequestHandler((request, callback) => {
    if (finished || request.frame !== contents.mainFrame || !request.videoRequested || !grants.length) {
      callback(null);
      return;
    }
    const { source, audio } = grants.shift();
    callback({ video: source, ...(audio && request.audioRequested ? { audio: "loopback" } : {}) });
  });

  ipc.handle("picker-options", () => ({
    microphone, mac,
    supportsSystemAudio: !mac || parseInt(process.getSystemVersion(), 10) >= 13,
    nativeCapture: Boolean(native?.setRecordingPaused)
  }));
  ipc.handle("screen-settings", () => {
    if (mac) return shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture");
  });
  ipc.handle("screen-previews", async () => {
    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 480, height: 270 } });
    if (mac && systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      throw new Error("Allow screen recording in System Settings, then quit and reopen The Dictator.");
    }
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    choices = sources;
    return sources.map((source, index) => {
      const display = displays.find(d => String(d.id) === source.display_id);
      const size = display?.size;
      const jpeg = source.thumbnail.isEmpty() ? null : source.thumbnail.toJPEG(72);
      return {
        id: source.id,
        name: display?.label || source.name || `Screen ${index + 1}`,
        primary: display?.id === primary.id,
        resolution: size ? `${size.width} × ${size.height}` : "",
        image: jpeg && jpeg.length ? `data:image/jpeg;base64,${jpeg.toString("base64")}` : ""
      };
    });
  });

  // Both engines may record only a current, unique selection from this picker.
  function selectedSources(ids) {
    if (finished || output || !Array.isArray(ids) || !ids.length || ids.length !== new Set(ids).size) {
      throw new Error("Choose the screens to record.");
    }
    return ids.map(id => {
      const source = choices.find(item => item.id === id);
      if (!source) throw new Error("A display changed. Choose the screens again.");
      return source;
    });
  }

  // Consume one display grant per getDisplayMedia request, with loopback on the first only.
  ipc.handle("select-screens", (_event, ids, audio) => {
    grants = selectedSources(ids).map((source, index) => ({ source, audio: index === 0 && audio === true }));
    contents.setBackgroundThrottling(false);
    capturedDisplays = grants.map(({ source }) => source.display_id);
    // ScreenCaptureKit builds its list of excluded windows when the stream opens.
    if (!mac) picker.hide();
  });
  ipc.handle("begin-video", async (_event, extension) => {
    if (finished || output || grants.length || !capturedDisplays.length) throw new Error("Screen capture was interrupted.");
    picker.hide();
    output = openRecording("Video", settings, extension === "mp4" ? "mp4" : "webm");
    try {
      await output;
    } catch (error) {
      output = null;
      contents.setBackgroundThrottling(true);
      throw error;
    }
  });
  // Shows the compact floating monitor window on an uncaptured display when recording goes live.
  function showLiveMonitorWindow() {
    running = true;
    startedAt = performance.now();
    picker.hide();
    const current = screen.getDisplayMatching(picker.getBounds());
    const free = display => !capturedDisplays.includes(String(display.id));
    const display = free(current) ? current : screen.getAllDisplays().find(free) || current;
    picker.setTitle("Screen recording");
    // Move while hidden so Windows uses the destination screen's scale for the new size.
    if (display.id !== current.id) positionWindow(picker, display);
    picker.setMinimumSize(0, 0);
    picker.setContentSize(336, 326);
    positionWindow(picker, display, true);
    picker.setResizable(false);
    picker.showInactive();
    onStarted();
  }

  // Reserve the entire start as soon as it begins. A close or quit can then await
  // the same operation and stop a capture that came online during cancellation.
  ipc.handle("start-native-video", async (_event, request) => {
    if (!native) return false;
    const sources = selectedSources(request?.ids);
    const displayIds = sources.map(source => Number(source.display_id));
    if (displayIds.some(id => !Number.isInteger(id) || id <= 0)) return false;
    capturedDisplays = displayIds.map(String);
    const captureMic = request.mic !== "off";
    let canFallback = false;
    output = (async () => {
      const file = await openRecording("Video", settings, "native");
      try {
        if (finished) return file;
        if (captureMic && !await systemPreferences.askForMediaAccess("microphone")) {
          throw new Error("Allow microphone access in System Settings or select Off.");
        }
        if (finished) return file;
        canFallback = true;
        await native.startScreenRecording({
          displayIds, outputPath: file.partial, excludePid: process.pid,
          captureSystemAudio: request.systemAudio === true, captureMic,
          micDeviceId: request.mic, micLabel: request.micLabel,
          fps: displayIds.length === 1 ? 30 : displayIds.length === 2 ? 24 : 20,
          bitrate: displayIds.length === 1 ? 6000000 : displayIds.length === 2 ? 5000000 : 4500000
        });
        nativeActive = true;
        return file;
      } catch (error) {
        await file.discard();
        throw error;
      }
    })();
    try {
      await output;
    } catch (error) {
      output = null;
      if (finished) return false;
      // Electron can open hashed microphone IDs and handle an unavailable hardware encoder.
      if (canFallback) return false;
      throw error;
    }
    if (finished) return false;
    showLiveMonitorWindow();
    // Check capture health independently of the preview so hidden controls can sleep.
    healthTimer = setInterval(() => {
      const status = native.getRecordingStatus();
      if (status.error || !status.running) void finish("saved", status.error || "Screen capture stopped.");
    }, 1000);
    return true;
  });

  ipc.on("native-gains", (_event, micGain, sysGain) => {
    if (nativeActive) native.setRecordingGains(Number(micGain) || 0, Number(sysGain) || 0);
  });

  ipc.handle("native-monitor-tick", (_event, wantPreview) => {
    if (!nativeActive || pausedAt || !picker.isVisible()) return {};
    const { micLevel, systemLevel } = native.getRecordingStatus();
    const jpeg = wantPreview && native.getPreviewJpeg(340, 0.65);
    return { micLevel, systemLevel, preview: jpeg?.length ? "data:image/jpeg;base64," + jpeg.toString("base64") : "" };
  });

  // Do not accept a stop until the recorder has attached its listener and actually started.
  ipc.on("video-live", () => {
    if (finished || running || !output || nativeActive) return;
    showLiveMonitorWindow();
  });
  ipc.on("hide-controls", () => { if (running) picker.hide(); });
  ipc.on("pause-recording", (_event, paused) => requestPause(paused));
  ipc.on("stop-recording", () => { if (running) stop(false); });
  picker.on("show", () => {
    if (!finished && !contents.isDestroyed()) contents.send("monitor-visibility", true);
  });
  picker.on("hide", () => {
    if (!finished && !contents.isDestroyed()) contents.send("monitor-visibility", false);
  });
  ipc.handle("video-data", async (_event, bytes) => {
    if (finished || nativeActive || !running || !(bytes instanceof ArrayBuffer)) throw new Error("Video recording stopped.");
    await (await output).append(Buffer.from(bytes));
  });
  ipc.on("end-video", (_event, status, message) => void finish(status, message));

  // Freeze the same elapsed time for the preview and the WebM duration, even if hidden.
  function setPaused(paused) {
    if (!running || finished || stoppedAt || paused === Boolean(pausedAt)) return false;
    const now = performance.now();
    if (nativeActive) native.setRecordingPaused(paused);
    if (!paused) startedAt += now - pausedAt;
    pausedAt = paused ? now : 0;
    contents.send("video-paused", paused, now - startedAt);
    return true;
  }

  // Finalize only after the renderer has flushed its last chunk. Cancellation and failures
  // discard the partial file. In either case there must be no left-over capture permission.
  async function finish(status, message) {
    if (finished) return;
    finished = true;
    clearInterval(healthTimer);
    session.setDisplayMediaRequestHandler(null);
    if (!picker.isDestroyed()) picker.destroy();

    try {
      const file = await output;
      let missingSystemAudio;
      if (nativeActive) {
        if (!message) message = native.getRecordingStatus().error;
        ({ missingSystemAudio } = await native.stopScreenRecording(status !== "saved"));
      }
      if (status === "saved" && file) {
        const saved = await file.finish((stoppedAt || pausedAt || performance.now()) - startedAt);
        result.resolve({ ...saved, interrupted: message, missingSystemAudio });
      } else {
        await file?.discard();
        if (status === "error") throw new Error(message || "Screen recording failed.");
        result.resolve({ cancelled: true });
      }
    } catch (error) {
      const file = await output?.catch(() => null);
      await file?.discard().catch(() => {});
      if (status === "cancelled") result.resolve({ cancelled: true });
      else result.reject(error);
    }
  }

  // A second shortcut cancels an open picker, or stops an active recording safely.
  function stop(discard) {
    if (finished || stoppedAt) return;
    stoppedAt = pausedAt || performance.now();
    if (!running) void finish("cancelled");
    else if (nativeActive) void finish(discard ? "cancelled" : "saved");
    else contents.send("stop-video", discard);
  }

  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", event => event.preventDefault());
  contents.on("did-start-navigation", event => {
    if (event.isMainFrame && !event.isSameDocument && contents.getURL()) void finish("cancelled");
  });
  contents.on("render-process-gone", () => void finish("error", "The recording window stopped responding."));
  picker.on("close", event => {
    event.preventDefault();
    if (running) picker.hide();
    else stop(false);
  });
  picker.once("closed", () => void finish("cancelled"));
  picker.loadFile(path.join(__dirname, "picker.html")).catch(error => void finish("error", error.message));
  return {
    stop, setPaused, done: result.promise,
    showControls() {
      if (running && !finished && !stoppedAt) picker.show();
    }
  };
}

module.exports = { createVideoSession };
