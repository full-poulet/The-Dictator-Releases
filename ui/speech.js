// The main process lists only the models this device can run.
let localModels = [];
let latestCatalog;

function selectedModel() {
  return localModels.find(model => model.id === settings.localModel);
}

// Keep download issues beside the retry button until the user acts.
function speechNotice(message = "") {
  ui.speechNotice.hidden = !message;
  ui.speechNotice.textContent = message;
}

// Reflect the chosen provider and its readiness in both the sidebar and Speech.
function renderSpeech() {
  const local = settings.transcriptionProvider === "local";
  const model = selectedModel();
  const ready = local ? model?.installed : settings.hasApiKey;
  renderStudio();
  ui.providerLocal.setAttribute("aria-pressed", String(local));
  ui.providerOpenAI.setAttribute("aria-pressed", String(!local));
  ui.localPanel.hidden = !local;
  ui.openAIPanel.hidden = local;
  ui.engine.classList.toggle("ready", Boolean(ready));
  ui.providerName.textContent = local ? "On device" : "OpenAI";
  ui.modelName.textContent = local
    ? ready ? model.name.replace(/ (?:Large v3 Turbo|v3) \((.+)\)$/, " · $1") : "Set up speech"
    : ready ? settings.model : "Add API key";
  ui.keyState.textContent = settings.hasApiKey ? "Saved" : "No key saved";
  ui.keyState.classList.toggle("ready", settings.hasApiKey);
  ui.apiKey.placeholder = settings.hasApiKey ? "Enter a new key to replace it" : "Enter your API key";
  ui.clearApiKey.hidden = !settings.hasApiKey;
  ui.keySummary.textContent = settings.hasApiKey ? "API key saved" : "Add an API key to start dictating.";
  if (!model) return;
  const busy = model.downloading;
  const partial = !model.installed && model.bytesOnDisk > 0;
  const mb = bytes => Math.round(bytes / 1000000) + " MB";
  ui.localLanguageField.hidden = !model.supportsLanguageHint;
  ui.modelDescription.textContent = model.description;
  ui.modelState.classList.toggle("ready", model.installed);
  ui.modelState.textContent = busy ? "Downloading…" : model.installed ? "Ready" : partial ? "Partial download" : "Not downloaded";
  ui.modelSize.textContent = model.installed ? mb(model.bytesOnDisk) + " on disk"
    : (partial ? mb(model.bytesOnDisk) + " of " : "") + mb(model.sizeBytes);
  ui.downloadProgress.hidden = ui.cancelLocalModelDownload.hidden = !busy;
  ui.downloadLocalModel.hidden = busy || model.installed;
  ui.deleteLocalModel.hidden = busy || (!model.installed && !partial);
  ui.downloadLocalModel.querySelector("span").textContent = partial ? "Resume download" : "Download model";
  if (busy) updateProgress(model.progress);
}

// Refresh disk sizes and completed models after a download, cancellation or deletion.
async function refreshLocalModels() {
  const { models } = await api.listLocalModels();
  localModels = models;
  ui.localModel.replaceChildren(...models.map(model => new Option(model.name, model.id)));
  ui.localModel.value = settings.localModel;
  renderSpeech();
}

// During a download, update only the selected model's progress.
function updateProgress(progress) {
  const value = progress?.percent || 0;
  ui.downloadProgress.value = value;
  ui.modelState.textContent = "Downloading · " + value + "%";
}

api.onLocalModelProgress(progress => {
  const model = localModels.find(item => item.id === progress.modelId);
  if (!model || progress.status !== "downloading") return;
  model.progress = progress;
  if (model === selectedModel()) updateProgress(progress);
});

ui.downloadLocalModel.onclick = async () => {
  const model = selectedModel();
  speechNotice();
  model.downloading = true;
  renderSpeech();
  try {
    const result = await api.downloadLocalModel(model.id);
    if (result.installed) setStatus(model.name + " is ready.");
  } catch (error) {
    speechNotice(toErrorMessage(error, "Download failed. Try again."));
  } finally {
    await refreshLocalModels();
  }
};

ui.cancelLocalModelDownload.onclick = async () => {
  try {
    await api.cancelLocalModelDownload(settings.localModel);
  } catch (error) {
    speechNotice(toErrorMessage(error, "Couldn’t cancel the download."));
  }
};

ui.deleteLocalModel.onclick = async () => {
  const model = selectedModel();
  if (!await confirmRemoval("Delete speech model?", model.name + " will be removed from this device. You can download it again.", "Delete model")) return;
  speechNotice();
  try {
    await api.deleteLocalModel(model.id);
    await refreshLocalModels();
  } catch (error) {
    speechNotice(toErrorMessage(error, "Couldn’t delete this model."));
  }
};

// Ask for suggestions only when someone uses the cloud or writing settings.
async function refreshCloudModels(forceRefresh = false) {
  try {
    const request = api.listAvailableModels({ forceRefresh });
    latestCatalog = request;
    const catalog = await request;
    if (request !== latestCatalog) return;
    const ids = new Set([...catalog.transcriptionModels, settings.model]);
    ui.model.replaceChildren(...Array.from(ids, id => new Option(id, id)));
    ui.model.value = settings.model;
    ui.writingModels.replaceChildren(...catalog.allModels.map(id => new Option(id, id)));
  } catch (error) {
    setStatus(toErrorMessage(error, "Couldn’t load OpenAI models."), "error");
  }
}

// Keep the saved key in the main process. Clear a replaced key from the form.
async function saveKey(payload) {
  ui.saveApiKey.disabled = ui.clearApiKey.disabled = true;
  try {
    await enqueueSettingsSave(payload);
    ui.apiKey.value = "";
    renderSpeech();
    setStatus(settings.hasApiKey ? "API key saved." : "API key removed.");
    void refreshCloudModels(true);
  } catch (error) {
    setStatus(toErrorMessage(error, "Couldn’t update the API key."), "error");
  } finally {
    ui.saveApiKey.disabled = ui.clearApiKey.disabled = false;
  }
}

ui.apiKey.form.onsubmit = event => {
  event.preventDefault();
  const apiKey = ui.apiKey.value.trim();
  if (apiKey) saveKey({ apiKey });
};
ui.clearApiKey.onclick = async () => {
  if (await confirmRemoval("Remove API key?", "OpenAI transcription, Email and Ask AI will need a key again. On-device dictation stays available.", "Remove key")) {
    await saveKey({ clearApiKey: true });
  }
};
