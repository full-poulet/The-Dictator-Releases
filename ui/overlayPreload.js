const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("overlayAPI", {
  copy: request => ipcRenderer.send("overlay-copy", request),
  hide: () => ipcRenderer.send("overlay-hide"),
  setPaused: (start, paused) => ipcRenderer.send("overlay-pause", start, paused),
  onState: (callback) => {
    const listener = (_event, state) => {
      callback(state && typeof state === "object" ? state : {});
    };
    ipcRenderer.on("overlay-state", listener);
    return () => ipcRenderer.removeListener("overlay-state", listener);
  }
});
