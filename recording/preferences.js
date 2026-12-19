const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const { recordingChange, recordingSettings, defaultFolder } = require("./files");
const { normalizeLocalModelId, normalizeLocalLanguage } = require("./localTranscriber");
const { DEFAULT_MODEL, DEFAULT_WRITING_MODEL, transcriptionModel } = require("./openai");
const { normalizeShortcuts } = require("./shortcuts");

let config;

// Whitespace-only values count as unset, including names from older profiles.
function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Keep the original words for the five most recent dictations, including AI requests.
function history(items) {
  if (!Array.isArray(items)) return [];
  const entries = [];
  for (const item of items) {
    const words = text(item?.text);
    if (!words) continue;
    const time = Math.floor(Number(item.createdAt));
    const createdAt = time > 0 && time <= 8640000000000000 ? time : Date.now();
    entries.push({
      id: text(item.id) || "tx-" + createdAt + "-" + entries.length,
      text: words.slice(0, 12000),
      mode: ["email", "general"].includes(item.mode) ? item.mode : "dictation",
      createdAt
    });
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt).slice(0, 5);
}

// Read old and new profiles the same way on both desktops.
function normalize(raw = {}) {
  return {
    apiKey: text(raw.apiKey),
    ...normalizeShortcuts(raw),
    recordings: recordingSettings(raw.recordings),
    dictationOutput: ["file", "path"].includes(raw.dictationOutput) ? raw.dictationOutput : "text",
    transcriptionProvider: raw.transcriptionProvider === "openai" ? "openai" : "local",
    localModel: normalizeLocalModelId(raw.localModel),
    localLanguage: normalizeLocalLanguage(raw.localLanguage),
    model: text(raw.model) || DEFAULT_MODEL,
    emailModel: text(raw.emailModel) || DEFAULT_WRITING_MODEL,
    generalModel: text(raw.generalModel) || DEFAULT_WRITING_MODEL,
    microphoneDeviceId: text(raw.microphoneDeviceId),
    emailSenderName: text(raw.emailSenderName).slice(0, 120),
    startOnLogin: raw.startOnLogin === true,
    transcriptHistory: history(raw.transcriptHistory)
  };
}

// Use the existing per-user settings file. Opening Studio never rewrites it.
async function loadConfig() {
  if (!config) {
    try {
      const raw = await fs.readFile(path.join(app.getPath("userData"), "config.json"), "utf8");
      config = normalize(JSON.parse(raw) || {});
    } catch {
      config = normalize();
    }
  }
  return config;
}

// Publish the new preferences to the recorder only after saving them.
async function saveConfig(values) {
  const next = normalize(values);
  const directory = app.getPath("userData");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "config.json"), JSON.stringify(next, null, 2), { mode: 0o600 });
  config = next;
  return next;
}

// The main process loads the profile before it registers the global shortcuts.
function getDestinations() {
  return config?.recordings ?? recordingSettings();
}

// Keep the profile, speech service and shortcut bindings consistent across the two apps.
function registerPreferences({ shortcuts, localTranscriber, applyStartOnLogin, systemSettings, refreshTray }) {
  // Send only display fields to the renderer. Never send the saved key.
  function snapshot(saved) {
    return {
      hasApiKey: Boolean(saved.apiKey),
      ...shortcuts.snapshot(saved),
      recordings: saved.recordings,
      dictationOutput: saved.dictationOutput,
      defaultFolder: defaultFolder(),
      transcriptionProvider: saved.transcriptionProvider,
      localModel: saved.localModel,
      localLanguage: saved.localLanguage,
      model: saved.model,
      emailModel: saved.emailModel,
      generalModel: saved.generalModel,
      emailSenderName: saved.emailSenderName,
      microphoneDeviceId: saved.microphoneDeviceId,
      ...systemSettings()
    };
  }

  ipcMain.handle("get-settings", async () => snapshot(await loadConfig()));
  ipcMain.handle("save-settings", async ({ sender }, payload) => {
    const updates = payload || {};
    const change = await recordingChange(BrowserWindow.fromWebContents(sender), loadConfig, updates.recording);
    if (!change) return null;
    const current = await loadConfig();
    const next = { ...current, recordings: { ...current.recordings, ...change } };
    for (const field of ["dictationOutput", "transcriptionProvider", "localModel", "localLanguage", "emailModel",
      "generalModel", "microphoneDeviceId", "emailSenderName"]) {
      if (typeof updates[field] === "string") next[field] = updates[field];
    }
    if (typeof updates.model === "string") {
      const model = text(updates.model);
      if (!model || await transcriptionModel(current.apiKey, model) !== model) {
        throw new Error("Selected transcription model is not currently available for this API key.");
      }
      next.model = model;
    }
    if (text(updates.apiKey)) next.apiKey = updates.apiKey;
    if (updates.clearApiKey === true) next.apiKey = "";
    if (typeof updates.startOnLogin === "boolean") next.startOnLogin = updates.startOnLogin;

    const saved = await shortcuts.save(next, updates, saveConfig);
    if (typeof updates.startOnLogin === "boolean") applyStartOnLogin(saved.startOnLogin);
    if (updates.transcriptionProvider === "openai") localTranscriber.shutdownWhenIdle();
    refreshTray?.();
    return snapshot(saved);
  });

  ipcMain.handle("get-transcript-history", async () => ({ items: (await loadConfig()).transcriptHistory }));
  ipcMain.handle("append-transcript-history", async (_, entry) => {
    const current = await loadConfig();
    if (!text(entry?.text)) return { items: current.transcriptHistory };
    const createdAt = Date.now();
    const item = { id: "tx-" + createdAt + "-" + Math.random().toString(16).slice(2, 8),
      createdAt, mode: entry.mode, text: entry.text };
    const saved = await saveConfig({ ...current, transcriptHistory: [item, ...current.transcriptHistory] });
    return { items: saved.transcriptHistory };
  });
  ipcMain.handle("clear-transcript-history", async () => {
    await saveConfig({ ...await loadConfig(), transcriptHistory: [] });
    return { items: [] };
  });
}

module.exports = { loadConfig, getDestinations, registerPreferences };
