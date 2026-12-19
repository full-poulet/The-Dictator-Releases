const { contextBridge, ipcRenderer } = require("electron");

// This window can select screens and stream data only to its own recording.
contextBridge.exposeInMainWorld("capture", {
  options: () => ipcRenderer.invoke("picker-options"),
  show: () => ipcRenderer.send("show-picker"),
  previews: () => ipcRenderer.invoke("screen-previews"),
  openSettings: () => ipcRenderer.invoke("screen-settings"),
  select: (ids, audio) => ipcRenderer.invoke("select-screens", ids, audio),
  begin: (extension) => ipcRenderer.invoke("begin-video", extension),
  startNative: (payload) => ipcRenderer.invoke("start-native-video", payload),
  setNativeGains: (micGain, systemGain) => ipcRenderer.send("native-gains", micGain, systemGain),
  nativeMonitorTick: (wantPreview) => ipcRenderer.invoke("native-monitor-tick", Boolean(wantPreview)),
  started: () => ipcRenderer.send("video-live"),
  hide: () => ipcRenderer.send("hide-controls"),
  setPaused: paused => ipcRenderer.send("pause-recording", paused),
  onPaused: callback => ipcRenderer.on("video-paused", (_, paused, elapsed) => callback(paused, elapsed)),
  stop: () => ipcRenderer.send("stop-recording"),
  append: bytes => ipcRenderer.invoke("video-data", bytes),
  finish: (status, message) => ipcRenderer.send("end-video", status, message),
  onStop: callback => ipcRenderer.on("stop-video", (_event, discard) => callback(discard)),
  onVisibility: callback => ipcRenderer.on("monitor-visibility", (_event, visible) => callback(Boolean(visible)))
});
