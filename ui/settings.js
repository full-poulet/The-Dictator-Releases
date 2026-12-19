// Save only what changed so a slow write cannot undo edits to another control.
async function saveField(key, value) {
  try {
    await enqueueSettingsSave({ [key]: value });
  } catch (error) {
    setStatus(toErrorMessage(error, "Couldn’t save this setting."), "error");
  }
  return settings[key];
}

let microphoneSave;
let deviceRequest;

// A reconnect may race both a previous device scan and the user's latest selection.
async function refreshMicrophones() {
  const request = navigator.mediaDevices.enumerateDevices();
  deviceRequest = request;
  const devices = await request.catch(() => []);
  if (request !== deviceRequest) return;
  const preferred = microphoneSave ? ui.microphone.value : settings.microphoneDeviceId;
  const inputs = devices.filter(device => device.kind === "audioinput" && device.deviceId && device.deviceId !== "default");
  ui.microphone.replaceChildren(new Option("System microphone", ""),
    ...inputs.map((device, i) => new Option(device.label || "Microphone " + (i + 1), device.deviceId)));
  if (preferred && !inputs.some(device => device.deviceId === preferred)) {
    const missing = new Option("System · saved mic offline", preferred);
    missing.disabled = true;
    ui.microphone.add(missing);
  }
  ui.microphone.value = preferred || "";
}

// Retain the saved input for reconnect, but use a working device for this recording.
function availableMicrophone() {
  return ui.microphone.selectedOptions[0]?.disabled ? "" : ui.microphone.value;
}

// If a previously selected device has disappeared, try the system input for this take.
async function getRecordingStream() {
  const selected = availableMicrophone();
  const usedDefaultFallback = Boolean(ui.microphone.selectedOptions[0]?.disabled);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: selected ? { deviceId: { exact: selected } } : true });
    return { stream, usedDefaultFallback };
  } catch (error) {
    if (!selected || !["OverconstrainedError", "NotFoundError"].includes(error.name)) throw error;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    refreshMicrophones();
    return { stream, usedDefaultFallback: true };
  }
}

// Release the microphone immediately without starting a recording.
ui.testMic.onclick = async () => {
  ui.testMic.disabled = true;
  try {
    const { stream, usedDefaultFallback } = await getRecordingStream();
    for (const track of stream.getTracks()) track.stop();
    ui.micStatus.textContent = usedDefaultFallback ? "Using the system microphone. The selected input is unavailable." : "Microphone access is working.";
    ui.openMicrophoneSettings.hidden = true;
    await refreshMicrophones();
  } catch (error) {
    ui.micStatus.textContent = toErrorMessage(error, "Check microphone access in system settings.");
    ui.openMicrophoneSettings.hidden = false;
  } finally {
    syncModeButtons();
  }
};

// macOS needs Accessibility to paste. A missing permission never prevents recording.
async function checkAccessibility() {
  if (!api.checkAccessibilityPermission) return;
  const status = await api.checkAccessibilityPermission().catch(() => null);
  if (status?.supported) showAccessibilityHelp(status.granted ? "" : "Allow Accessibility for automatic paste and the Control tap.");
}

ui.recheckAccessibility.onclick = checkAccessibility;
ui.openAccessibilitySettings.onclick = () => api.openAccessibilitySettings()
  .catch(() => setStatus("Open Privacy & Security → Accessibility in System Settings.", "error"));
ui.openMicrophoneSettings.onclick = () => api.openMicrophoneSettings()
  .catch(() => setStatus("Check microphone access in system settings.", "error"));
ui.microphone.onchange = async () => {
  const value = ui.microphone.value;
  const save = saveField("microphoneDeviceId", value);
  microphoneSave = save;
  const saved = await save;
  if (save !== microphoneSave) return;
  microphoneSave = null;
  if (saved !== value) refreshMicrophones();
};
navigator.mediaDevices.addEventListener("devicechange", () => {
  if (settings) refreshMicrophones();
});

// Reflect the login item's actual system state, including approval on macOS.
function renderLogin() {
  ui.startOnLogin.checked = settings.startOnLogin;
  ui.startOnLoginHint.hidden = settings.startOnLoginStatus !== "requires-approval";
}

ui.startOnLogin.onchange = async () => {
  await saveField("startOnLogin", ui.startOnLogin.checked);
  renderLogin();
};

for (const key of ["emailModel", "generalModel", "emailSenderName", "localLanguage", "model", "localModel"]) {
  const field = ui[key];
  if (field.tagName === "INPUT") {
    field.onkeydown = event => { if (event.key === "Enter") field.blur(); };
  }
  field.onchange = async () => {
    const value = field.value;
    const saved = await saveField(key, value.trim());
    if (field.value === value) field.value = saved;
    if (key === "localModel" || key === "model") {
      speechNotice();
      renderSpeech();
    }
  };
}

// Switching providers never changes the provider attached to a recording already in progress.
async function chooseProvider(provider) {
  await saveField("transcriptionProvider", provider);
  speechNotice();
  renderSpeech();
  if (settings.transcriptionProvider === "openai") refreshCloudModels();
}

ui.providerLocal.onclick = () => chooseProvider("local");
ui.providerOpenAI.onclick = () => chooseProvider("openai");

// The main process keeps the latest check available across hidden launches and reloads.
let updateStatus;
function renderUpdate() {
  if (!updateStatus) return;
  const { state, message, notes } = updateStatus;
  const ready = state === "ready";
  const busy = isStartingRecording || mediaRecorder || isTranscribing || fileAction || lastResult?.busy;
  const recovery = lastResult?.audio && !lastResult.fileId && !lastResult.text;
  const blocked = busy ? "Finish the current task before restarting."
    : recovery ? "Save or dismiss the unsaved audio in Studio before restarting."
    : localModels.some(model => model.downloading) ? "Finish the model download before restarting." : "";
  ui.updateBadge.hidden = !ready;
  ui.updateStatusMessage.textContent = ready && blocked ? blocked : message;
  ui.updateNotes.hidden = !notes;
  ui.updateNotes.textContent = notes || "";
  ui.installUpdateNow.hidden = !ready;
  ui.installUpdateNow.disabled = Boolean(blocked);
  ui.checkForUpdates.hidden = ready;
  ui.checkForUpdates.disabled = !["idle", "error"].includes(state);
}

// Tray and Studio both lead here, so there is only one way to approve a restart.
function setUpUpdates() {
  if (!settings.updateStatus) return;
  updateStatus = settings.updateStatus;
  ui.updatePanel.hidden = false;
  renderUpdate();
  api.onUpdaterStatus(status => {
    updateStatus = status;
    renderUpdate();
  });
  api.onShowUpdates(() => visit("preferences"));
  ui.checkForUpdates.onclick = () => api.checkForUpdates().catch(() => setStatus("Couldn’t check for updates.", "error"));
  ui.installUpdateNow.onclick = async () => {
    await saveSettingsQueue;
    renderUpdate();
    if (ui.installUpdateNow.disabled || ui.installUpdateNow.hidden) return;
    if (!await api.quitAndInstallUpdate().catch(() => false)) renderUpdate();
  };
}

// Start with local data. Cloud suggestions and microphone permission are requested on demand.
async function loadStudio() {
  const loadShortcuts = bindShortcutFields({ save: enqueueSettingsSave, setStatus });
  settings = await api.getSettings();
  if (!api.checkAccessibilityPermission) {
    ui.accessibilityHelp = null;
    document.querySelectorAll(".trayName").forEach(el => { el.textContent = "system tray"; });
  }
  ui.version.textContent = "Version " + settings.appVersion;
  for (const key of ["emailSenderName", "emailModel", "generalModel", "localLanguage"]) {
    ui[key].value = settings[key];
  }
  ui.model.add(new Option(settings.model, settings.model));
  renderLogin();
  setUpUpdates();
  loadShortcuts(settings);
  ui.dictationOutput.value = settings.dictationOutput;
  ui.dictationOutput.disabled = ui.videoCopy.disabled = ui.audioCopy.disabled = false;
  loadRecordingSettings(settings);
  refreshMicrophones();
  checkAccessibility();
  updateHistory(api.getTranscriptHistory).catch(() => setStatus("Couldn’t load transcript history.", "error"));
  await refreshLocalModels();
}

loadStudio().catch(error => setStatus(toErrorMessage(error, "Couldn’t load settings."), "error"));
