const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("fallbackAPI", {
  getTranscript: () => ipcRenderer.invoke("get-fallback-transcript"),
  copyTranscript: (text) =>
    ipcRenderer.invoke("copy-fallback-transcript", {
      text
    }),
  closeWindow: () => ipcRenderer.send("close-fallback-window"),
  onTranscriptUpdated: (callback) => {
    const listener = (_event, payload) => callback(payload && typeof payload.text === "string" ? payload.text : "");
    ipcRenderer.on("fallback-transcript-updated", listener);
    return () => ipcRenderer.removeListener("fallback-transcript-updated", listener);
  }
});
