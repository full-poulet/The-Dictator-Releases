const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dictatorAPI", {
  saveAudio: (samples, output) => ipcRenderer.invoke("save-audio-file", samples, output),
  copyRecording: (id, output) => ipcRenderer.invoke("copy-recording", id, output),
  onCopyResult: callback => ipcRenderer.on("copy-result", (_, request) => callback(request)),
  openRecordings: kind => ipcRenderer.invoke("open-recordings", kind),
  toggleVideo: () => ipcRenderer.send("toggle-video"),
  recordVideo: microphone => ipcRenderer.invoke("record-video", microphone),
  onVideoStarted: callback => ipcRenderer.on("video-started", () => callback()),
  setPaused: paused => ipcRenderer.send("pause-recording", paused),
  onRecordingPaused: callback => ipcRenderer.on("recording-paused", (_, paused) => callback(paused)),
  onAudioFile: callback => ipcRenderer.on("shortcut-audio-file", () => callback()),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  saveSettings: (payload) => ipcRenderer.invoke("save-settings", payload),
  listAvailableModels: (options) => ipcRenderer.invoke("list-available-models", options || {}),
  getTranscriptHistory: () => ipcRenderer.invoke("get-transcript-history"),
  appendTranscriptHistory: (text, mode) =>
    ipcRenderer.invoke("append-transcript-history", {
      text,
      mode
    }),
  clearTranscriptHistory: () => ipcRenderer.invoke("clear-transcript-history"),
  transcribeAudio: take => ipcRenderer.invoke("transcribe-audio", take),
  recordingTarget: () => ipcRenderer.invoke("recording-target"),
  microphoneBusy: (busy, options, starting) => ipcRenderer.send("microphone-busy", busy, options, starting),
  listLocalModels: () => ipcRenderer.invoke("list-local-models"),
  downloadLocalModel: (modelId) => ipcRenderer.invoke("download-local-model", { modelId }),
  cancelLocalModelDownload: (modelId) => ipcRenderer.invoke("cancel-local-model-download", { modelId }),
  deleteLocalModel: (modelId) => ipcRenderer.invoke("delete-local-model", { modelId }),
  onLocalModelProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("local-model-progress", listener);
    return () => ipcRenderer.removeListener("local-model-progress", listener);
  },
  formatEmailText: (text, senderName) =>
    ipcRenderer.invoke("format-email-text", {
      text,
      senderName
    }),
  formatGeneralPurposeText: (text) =>
    ipcRenderer.invoke("format-general-purpose-text", {
      text
    }),
  pasteTextToTargetApp: (text, targetPid) =>
    ipcRenderer.invoke("paste-text-to-active-app", {
      text,
      targetPid
    }),
  copyTranscript: (text) => ipcRenderer.invoke("copy-fallback-transcript", { text }),
  showFallbackTranscript: (text) =>
    ipcRenderer.invoke("show-fallback-transcript", {
      text
    }),
  openMicrophoneSettings: () => ipcRenderer.invoke("open-microphone-settings"),
  setOverlayState: (state) => ipcRenderer.send("set-overlay-state", state),
  syncRecordingState: (isRecording, mode, output) => ipcRenderer.send("sync-recording-state", isRecording, mode, output),
  showTrayBalloon: (title, content) => ipcRenderer.send("show-tray-balloon", { title, content }),
  onShowUpdates: callback => ipcRenderer.on("show-updates", () => callback()),
  checkForUpdates: () => ipcRenderer.invoke("check-for-updates"),
  quitAndInstallUpdate: () => ipcRenderer.invoke("quit-and-install-update"),
  onUpdaterStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("updater-status", listener);
    return () => ipcRenderer.removeListener("updater-status", listener);
  },
  onShortcutToggle: (callback) => {
    const listener = (_event, payload) => {
      if (payload && typeof payload === "object") {
        const mode = ["email", "general", "video", "audio"].includes(payload.mode) ? payload.mode : "dictation";
        callback(Boolean(payload.isRecording), mode);
        return;
      }
      callback(Boolean(payload), "dictation");
    };
    ipcRenderer.on("shortcut-toggle-recording", listener);
    return () => ipcRenderer.removeListener("shortcut-toggle-recording", listener);
  },
  onShortcutCancelDictation: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("shortcut-cancel-dictation", listener);
    return () => ipcRenderer.removeListener("shortcut-cancel-dictation", listener);
  },
  onWindowVisibility: (callback) => {
    const listener = (_event, visible) => callback(Boolean(visible));
    ipcRenderer.on("window-visibility", listener);
    return () => ipcRenderer.removeListener("window-visibility", listener);
  }
});
