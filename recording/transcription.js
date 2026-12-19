const { app, ipcMain, utilityProcess } = require("electron");
const path = require("node:path");
const { encodeAudio } = require("./files");
const { LocalTranscriber } = require("./localTranscriber");
const { listAvailableModelsForApiKey, uploadAudio } = require("./openai");
const { formatEmailText, formatGeneralPurposeText } = require("./writing");

// Register one speech service per app. The worker and models stay unloaded until first use.
function registerTranscription({ appDir, loadConfig, onLog }) {
  const local = new LocalTranscriber({
    appDir, utilityProcess, onLog,
    modelsBaseDir: path.join(app.getPath("userData"), "local-models")
  });

  // Model management requires an explicit ID. An invalid delete must never remove the default.
  ipcMain.handle("list-local-models", async () => ({ models: await local.listModels() }));
  ipcMain.handle("download-local-model", ({ sender }, { modelId } = {}) =>
    local.downloadModel(modelId, progress => {
      if (!sender.isDestroyed()) sender.send("local-model-progress", progress);
    }));
  ipcMain.handle("cancel-local-model-download", (_, { modelId } = {}) => ({ cancelled: local.cancelDownload(modelId) }));
  ipcMain.handle("delete-local-model", (_, { modelId } = {}) => local.deleteModel(modelId));

  // The microphone pins its provider at start. Only a cloud recording can reach the upload.
  ipcMain.handle("transcribe-audio", async (_, take) => {
    if (take?.provider === "local") {
      return { text: await local.transcribePcm(take.pcmSamples, take.sampleRate, take.local) };
    }
    // A file-first dictation stays local unless the user explicitly chooses Text via OpenAI.
    if (take?.provider === "openai" && take.requestText && take.samples instanceof Float32Array) {
      take = { audioBuffer: await encodeAudio(take.samples, "wav"), mimeType: "audio/wav", provider: "openai" };
    }
    if (take?.provider !== "openai" || !take.audioBuffer) throw new Error("Missing dictation audio or provider.");
    return { text: await uploadAudio(take, await loadConfig()) };
  });

  ipcMain.handle("list-available-models", async (_, options) =>
    listAvailableModelsForApiKey((await loadConfig()).apiKey, { forceRefresh: options?.forceRefresh }));
  ipcMain.handle("format-email-text", async (_, data) => ({
    text: await formatEmailText(await loadConfig(), data?.text, data?.senderName)
  }));
  ipcMain.handle("format-general-purpose-text", async (_, data) => ({
    text: await formatGeneralPurposeText(await loadConfig(), data?.text)
  }));
  return local;
}

module.exports = { registerTranscription };
