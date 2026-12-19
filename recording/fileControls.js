// Both settings windows use one recording at a time, including while a file is being saved.
const videoButton = document.getElementById("recordVideo");
const recordingOptions = document.getElementById("recordingOptions");
/** @type {"" | "folder" | "settings" | "audio" | "video"} */
let fileAction = "";
let destinations;
let videoOutput;
let videoRunning = false;

// All markup is fixed. Paths are filled in later as literal text.
for (const kind of ["audio", "video"]) {
  const audio = kind === "audio";
  recordingOptions.insertAdjacentHTML("beforeend", `
    <div class="destination">
      <div class="row">
        <h2>
          <span class="chip ${audio ? "" : "blue"}"><svg aria-hidden="true"><use href="icons.svg#${audio ? "note" : "screen"}"/></svg></span>
          ${audio ? "Audio" : "Video"}
        </h2>
        ${audio ? `<label class="field-name">Format
          <select id="audioFormat" aria-label="Audio format" title="WAV keeps full quality. MP3 makes smaller files.">
            <option value="wav">WAV</option>
            <option value="mp3">MP3</option>
          </select>
        </label>` : ""}
      </div>
      <div class="folder-actions">
        <button id="${kind}Folder" class="open-folder">
          <svg aria-hidden="true"><use href="icons.svg#folder"/></svg><span><bdi dir="ltr"></bdi></span>
        </button>
        <button id="${kind}Choose" class="plain" aria-label="Choose ${kind} folder">Choose…</button>
        <button id="${kind}Reset" class="plain" aria-label="Reset ${kind} folder" hidden>Reset</button>
      </div>
    </div>`);
  document.getElementById(kind + "Choose").onclick = () => changeFolder(kind, { choose: true });
  document.getElementById(kind + "Reset").onclick = () => changeFolder(kind, { reset: true });
  document.getElementById(kind + "Folder").onclick = async () => {
    try {
      await window.dictatorAPI.openRecordings(kind);
    } catch {
      setStatus("Could not open the folder. Check that it exists and you have access.", "error");
    }
  };
}

const audioFormat = document.getElementById("audioFormat");

// Save dropdowns independently of the recorder. The active take keeps its original choices.
for (const id of ["dictationOutput", "videoCopy", "audioCopy", "audioFormat"]) {
  const field = document.getElementById(id);
  field.onchange = async () => {
    const value = field.value;
    const kind = id === "videoCopy" ? "video" : "audio";
    const update = id === "audioFormat" ? { format: value } : { copyFile: value === "file" };
    try {
      const next = await enqueueSettingsSave(id === "dictationOutput" ? { dictationOutput: value }
        : { recording: { kind, ...update } });
      destinations = next.recordings;
    } catch {
      if (field.value === value) field.value = id === "dictationOutput" ? settings.dictationOutput
        : id === "audioFormat" ? destinations.audio.format : destinations[kind].copyFile ? "file" : "path";
      setStatus("Couldn’t save that default. Try again.", "error");
    }
    syncModeButtons();
  };
}

// Show both destinations from the last successful save.
function loadRecordingSettings({ recordings, defaultFolder }) {
  destinations = recordings;
  audioFormat.value = recordings.audio.format;
  for (const [kind, { folder, copyFile }] of Object.entries(recordings)) {
    const open = document.getElementById(kind + "Folder");
    open.querySelector("bdi").textContent = folder || defaultFolder;
    open.title = `Open ${folder || defaultFolder}`;
    open.setAttribute("aria-label", `Open ${kind} folder ${folder || defaultFolder}`);
    const reset = document.getElementById(kind + "Reset");
    reset.title = "Use " + defaultFolder;
    reset.hidden = !folder;
    document.getElementById(kind + "Copy").value = copyFile ? "file" : "path";
  }
  syncModeButtons();
}

// Serialize with other saves and preserve keyboard focus after the native dialog closes.
async function changeFolder(kind, update) {
  const active = document.activeElement;
  fileAction = update.choose ? "folder" : "settings";
  syncModeButtons();
  try {
    const saved = await enqueueSettingsSave({ recording: { kind, ...update } });
    if (saved) {
      loadRecordingSettings(saved);
      setStatus("Recording settings saved.", "idle");
    } else {
      setStatus("Folder unchanged.", "idle");
    }
  } catch {
    setStatus("Could not update recording settings. Try again.", "error");
  } finally {
    fileAction = "";
    syncModeButtons();
    if (document.activeElement === document.body && active) {
      (active.hidden ? document.getElementById(kind + "Choose") : active).focus({ preventScroll: true });
    }
  }
}

// An accelerator the app already owns reaches the main process before the editor sees it.
window.dictatorAPI.onShortcutToggle((shouldRecord, mode) => {
  if (shouldRecord) {
    if (!settings || ui.confirm.open) {
      window.dictatorAPI.syncRecordingState(false);
      return;
    }
    if (fileAction === "folder" || fileAction === "settings") {
      showShortcutOverlayError(fileAction === "folder" ? "Finish choosing a folder first." : "Saving recording settings…");
      window.dictatorAPI.syncRecordingState(false);
    } else if (document.hasFocus() && document.activeElement?.matches(".shortcut-input")) {
      document.activeElement.blur();
      shortcutWarning("That shortcut is already assigned. Clear the existing shortcut first.");
      setStatus("Shortcut unchanged.", "idle");
      window.dictatorAPI.syncRecordingState(false);
    } else if (mode === "video") {
      void startVideo();
    } else {
      void startRecording("shortcut", mode);
    }
    return;
  }
  if (fileAction === "video") window.dictatorAPI.toggleVideo();
  else if (isRecording) stopRecording();
  else if (isStartingRecording) stopAfterStart = true;
  else window.dictatorAPI.syncRecordingState(false);
});

videoButton.addEventListener("click", () => window.dictatorAPI.toggleVideo());

// Change only the destination. Stopping or restarting the recorder here would lose earlier speech.
function switchToVoiceNote() {
  if (!isRecording || currentRecordingMode !== "dictation") return;
  mediaRecorder?.live?.cancel();
  currentRecordingMode = "audio";
  shortcutTargetPid = null;
  window.dictatorAPI.syncRecordingState(true, "audio");
  syncModeButtons();
}

window.dictatorAPI.onAudioFile(switchToVoiceNote);

window.dictatorAPI.onVideoStarted(() => {
  videoRunning = true;
  videoButton.querySelector("span").textContent = "Stop recording";
  setStatus("Recording screen. Stop for the " + videoOutput + ".", "live");
  renderStudio();
});

// Show a recoverable result even when a clipboard or paste operation fails.
function reportFile(kind, saved, dictation) {
  if (saved.cancelled) {
    setOverlayState({ visible: false, phase: "idle", level: 0 });
    setStatus("Recording cancelled.", "idle");
    return;
  }
  const { copied, copyPath, fallback, pasted, needsAccessibility } = saved;
  if (needsAccessibility) showAccessibilityHelp("Enable Accessibility for The Dictator in System Settings.");
  const receipt = copied ? kind + (copyPath ? " path" : "") + (pasted ? " pasted" : " copied") : "Clipboard busy";
  const message = saved.interrupted ? "Stopped early. " + receipt : saved.missingSystemAudio ? "No system audio. " + receipt
    : fallback ? "Saved in default folder. " + receipt
    : needsAccessibility ? "Allow Accessibility to paste. " + receipt
    : pasted === false ? "Couldn’t paste. " + receipt : copied ? receipt : kind + " saved. Try copying again.";
  const status = fallback ? "Audio folder unavailable. Saved in " + fallback + ". " + receipt : message;
  const warning = saved.interrupted || (saved.missingSystemAudio && "Check System Audio Recording access.");
  const failed = !copied || Boolean(warning || fallback) || pasted === false;
  setStatus(warning ? warning + " " + status : status, failed ? "error" : "idle");
  presentResult({ kind: dictation ? "Dictation" : kind === "Video" ? "Screen recording" : "Voice note",
    fileId: saved.fileId, ...dictation }, message, failed);
}

// A direct voice note is always local. Only ordinary dictation offers a later transcript.
async function saveAudioFile(recording) {
  fileAction = "audio";
  syncModeButtons();
  const dictation = currentRecordingMode === "dictation";
  const audio = () => recording instanceof Float32Array ? recording : decodeBlobToMono16kFloat32(recording);
  const result = dictation ? { audio, speech: currentSpeech } : null;
  try {
    const samples = await audio();
    const saved = await api.saveAudio(samples, dictation ? currentOutput : undefined);
    reportFile("Audio", saved, result);
  } catch (error) {
    const message = toErrorMessage(error, "Could not save audio.");
    showShortcutOverlayError(message, { kind: dictation ? "Dictation" : "Voice note", audio, ...result });
  } finally {
    fileAction = "";
    currentRecordingSource = "button";
    currentRecordingMode = "dictation";
    shortcutTargetPid = null;
    syncModeButtons();
  }
}

// The picker owns its own streams. Reserve the settings recorder until the picker finishes.
async function startVideo() {
  if (isRecording || isStartingRecording || mediaRecorder || isTranscribing || fileAction) {
    window.dictatorAPI.syncRecordingState(false);
    return;
  }
  forgetResult();
  videoOutput = destinations.video.copyFile ? "video file" : "full video path";
  fileAction = "video";
  videoButton.querySelector("span").textContent = "Cancel selection";
  setOverlayState({ visible: false, phase: "idle", level: 0 });
  syncModeButtons();
  try {
    const result = await window.dictatorAPI.recordVideo(availableMicrophone());
    reportFile("Video", result);
  } catch (error) {
    showShortcutOverlayError(toErrorMessage(error, "Could not record video."));
  } finally {
    fileAction = "";
    videoRunning = isPaused = false;
    videoButton.querySelector("span").textContent = "Record screen";
    syncModeButtons();
  }
}
