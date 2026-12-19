// The two desktops use the same controls. Platform-only actions are exposed by their preload.
const api = window.dictatorAPI;
const ui = Object.fromEntries([...document.querySelectorAll("[id]")].map(node => [node.id, node]));
const TRANSCRIBE_TIMEOUT_MS = 120000;
const EMAIL_FORMAT_TIMEOUT_MS = 35000;
const modes = {
  dictation: { start: "Start dictation", name: "Dictation", icon: "wave", shortcut: "shortcut" },
  email: { start: "Dictate email", name: "Email", icon: "email", shortcut: "emailShortcut" },
  general: { start: "Ask AI", name: "Ask AI", icon: "spark", shortcut: "generalShortcut" }
};
const stage = document.querySelector(".stage");
const modeButtons = document.querySelectorAll("[data-mode]");
let selectedMode = "dictation";
let settings;
let saveSettingsQueue = Promise.resolve();
let statusTimer;
let visible = !document.hidden;

// Keep the current page, its heading and keyboard focus together.
function visit(page) {
  const current = document.querySelector("nav [data-page=" + page + "]");
  document.querySelector("nav [aria-current]")?.removeAttribute("aria-current");
  current.setAttribute("aria-current", "page");
  for (const section of document.querySelectorAll("#pages > section")) section.hidden = section.id !== page;
  const title = document.querySelector("h1");
  title.textContent = current.textContent;
  ui.pages.scrollTop = 0;
  title.focus({ preventScroll: true });
  ui.statusMessage.hidden = true;
  if (page === "transcripts") renderHistory();
  if (page === "preferences") checkAccessibility();
  if (settings && (page === "writing" || (page === "speech" && settings.transcriptionProvider === "openai"))) {
    refreshCloudModels();
  }
}

for (const button of document.querySelectorAll("[data-page]")) button.onclick = () => visit(button.dataset.page);

// Receipts disappear automatically. Recording state itself stays visible on the microphone.
function setStatus(message, tone = "idle") {
  clearTimeout(statusTimer);
  ui.statusMessage.textContent = message;
  ui.statusMessage.className = tone;
  ui.statusMessage.hidden = !message || tone === "live" || tone === "busy";
  if (!ui.statusMessage.hidden) {
    statusTimer = setTimeout(() => { ui.statusMessage.hidden = true; }, tone === "error" ? 6500 : 2200);
  }
}

// Await each settings write, including native folder dialogs. One failed save must not block the next.
function queueWrite(request) {
  const task = saveSettingsQueue.then(request);
  saveSettingsQueue = task.catch(() => {});
  return task;
}

// Retain the platform's actual selections, including fallback shortcuts.
function enqueueSettingsSave(payload) {
  return queueWrite(async () => {
    const saved = await api.saveSettings(payload);
    if (saved) Object.assign(settings, saved);
    return saved;
  });
}

// Focus Cancel first for actions that remove local data.
function confirmRemoval(title, detail, action) {
  ui.confirmTitle.textContent = title;
  ui.confirmDetail.textContent = detail;
  ui.confirmClear.textContent = action;
  ui.confirm.returnValue = "";
  ui.confirm.showModal();
  return new Promise(resolve => {
    ui.confirm.onclose = () => resolve(ui.confirm.returnValue === "yes");
  });
}

// Show the actual working shortcut, even if the requested key was taken by another app.
function shortcutHint(key) {
  const value = settings?.activeShortcuts?.[key];
  if (!value) return "";
  if (api.checkAccessibilityPermission) {
    const keys = value.toLowerCase().replace(/commandorcontrol|meta|super/, "command")
      .replace("ctrl", "control").replace("option", "alt").split("+");
    const symbols = { control: "⌃", alt: "⌥", shift: "⇧", command: "⌘" };
    return Object.keys(symbols).filter(key => keys.includes(key)).map(key => symbols[key]).join("") + keys.at(-1).toUpperCase();
  }
  return value.replace("CommandOrControl", "Ctrl").replace("Control", "Ctrl");
}

// Make the first click predictable when speech or writing still needs setup.
function setupPage() {
  if (selectedMode === "dictation" && settings?.dictationOutput !== "text") return;
  if (settings?.transcriptionProvider === "local" && !selectedModel()?.installed) return "speech";
  if ((settings?.transcriptionProvider === "openai" || selectedMode !== "dictation") && !settings?.hasApiKey) return "writing";
}

// Show the selected dictation result without suggesting a voice note will be uploaded.
function outputHint(output) {
  return output === "file" ? "Audio file" : output === "path" ? "Full audio path" : "Text";
}

// One stop control follows the recorder, including recordings started while Studio was hidden.
function renderStudio() {
  renderUpdate();
  const active = isRecording || isStartingRecording || isTranscribing || Boolean(mediaRecorder);
  const note = isRecording && currentRecordingMode === "audio";
  const canSwitch = isRecording && currentRecordingMode === "dictation";
  const mode = modes[active && !note ? currentRecordingMode : selectedMode] || modes[selectedMode];
  const canPause = isRecording || videoRunning;
  const canStop = canPause || isStartingRecording;
  ui.backToTake.hidden = !(isRecording || fileAction === "video");
  ui.deleteLocalModel.disabled = active || fileAction === "audio";
  ui.microphone.disabled = ui.testMic.disabled = active || Boolean(fileAction);
  ui.record.disabled = !settings || (Boolean(fileAction) && !videoRunning) || (active && !canStop);
  // Replace the unavailable action and leave Stop in its usual position.
  ui.voiceNote.hidden = videoRunning;
  videoButton.hidden = isRecording;
  ui.pause.hidden = !canPause;
  ui.pause.querySelector("use").setAttribute("href", "icons.svg#" + (isPaused ? "resume" : "pause"));
  ui.pause.querySelector("span").textContent = isPaused ? "Resume recording" : "Pause recording";
  ui.voiceNote.disabled = !settings || Boolean(fileAction) || (active && !note && !canSwitch);
  ui.voiceNote.classList.toggle("active", note);
  ui.voiceNote.querySelector("span").textContent = note ? "Stop voice note" : canSwitch ? "Switch to voice note" : "Voice note";
  ui.noteFormat.textContent = (isRecording ? noteSettings.format : audioFormat.value).toUpperCase();
  ui.videoHint.textContent = fileAction === "video" ? videoOutput : shortcutHint("videoShortcut");
  stage.classList.toggle("live", canPause);
  stage.classList.toggle("paused", canPause && isPaused);
  ui.record.querySelector("use").setAttribute("href", "icons.svg#" + (canStop ? "stop" : "mic"));
  for (const button of modeButtons) {
    button.disabled = active || Boolean(fileAction);
    button.setAttribute("aria-pressed", String(!note && !videoRunning && modes[button.dataset.mode] === mode));
  }
  if (canStop) {
    ui.recordLabel.textContent = videoRunning ? "Stop screen recording" : note ? "Stop voice note" : "Stop recording";
    ui.recordHint.textContent = isStartingRecording ? "Opening microphone…"
      : isPaused ? "Recording paused" : videoRunning ? "Recording screen"
      : note ? "Save and copy the " + (noteSettings.copyFile ? "file" : "full path") : currentRecordingMode === "dictation" ? outputHint(currentOutput) : mode.name;
  } else if (active || fileAction === "audio") {
    ui.recordLabel.textContent = isTranscribing ? "Transcribing…" : "Saving…";
    ui.recordHint.textContent = "";
  } else if (setupPage() === "speech") {
    ui.recordLabel.textContent = "Set up dictation";
    ui.recordHint.textContent = selectedModel()?.downloading ? "Check download progress" : "Choose a speech model";
  } else if (setupPage() === "writing") {
    ui.recordLabel.textContent = "Add an API key";
    ui.recordHint.textContent = mode.name + " uses OpenAI";
  } else {
    const shortcut = shortcutHint(mode.shortcut);
    const cloud = mode === modes.dictation && settings?.dictationOutput !== "text" ? outputHint(settings?.dictationOutput)
      : settings?.transcriptionProvider === "openai" ? "Audio goes to OpenAI"
      : mode !== modes.dictation ? "Text goes to OpenAI" : "";
    ui.recordLabel.textContent = mode.start;
    ui.recordHint.textContent = cloud ? [shortcut, cloud].filter(Boolean).join(" · ") : shortcut ? shortcut + " in any app" : "Click to start";
  }
}

for (const button of modeButtons) {
  button.onclick = () => {
    selectedMode = button.dataset.mode;
    renderStudio();
  };
}

// A new user can record a file immediately. Dictation needs a model or a configured provider.
ui.record.onclick = () => {
  if (videoRunning) return api.toggleVideo();
  if (isRecording) return stopRecording();
  if (isStartingRecording) {
    stopAfterStart = true;
    return;
  }
  const setup = setupPage();
  if (setup) {
    visit(setup);
    if (setup === "writing") ui.apiKey.focus();
    else if (!ui.downloadLocalModel.hidden) ui.downloadLocalModel.focus();
    return;
  }
  return startRecording("button", selectedMode);
};
ui.pause.onclick = () => api.setPaused(!isPaused);

// Studio owns the microphone. The screen picker handles its own capture and mix.
api.onRecordingPaused(paused => {
  if (!isRecording && !videoRunning) return;
  if (isRecording) {
    mediaRecorder.setPaused(paused);
    smoothedVoiceLevel = 0;
    lastLevel = -1;
    stage.style.removeProperty("--level");
  }
  isPaused = paused;
  renderStudio();
});
ui.voiceNote.onclick = () => {
  if (!isRecording) return startRecording("button", "audio");
  if (currentRecordingMode === "audio") return stopRecording();
  switchToVoiceNote();
};
api.onShortcutCancelDictation(cancelRecordingWithoutTranscription);
api.onWindowVisibility(shown => {
  visible = shown;
  if (shown && settings) {
    refreshMicrophones();
    renderHistory();
    checkAccessibility();
  }
});

// A window reload must release the microphone and active keyboard shortcuts.
window.addEventListener("beforeunload", () => {
  api.syncRecordingState(false);
  setOverlayState({ visible: false, phase: "idle", level: 0 });
  stopInputStream();
});
