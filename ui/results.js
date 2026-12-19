// Keep one take in memory. A new recording, dismissal or clearing dictation history releases it.
let lastResult;

// A receipt contains only action labels and a random ID. Neither speech nor a path leaves Studio.
function presentResult(result, message, warning = false) {
  lastResult = { ...result, id: crypto.randomUUID() };
  ui.lastResult.hidden = false;
  ui.resultName.textContent = result.kind;
  showResult(message, warning);
}

// Keep the same copy actions in Studio after the small, non-activating panel fades.
function showResult(message, warning = false, busy = false) {
  const item = lastResult;
  item.busy = busy;
  renderUpdate();
  const choices = {
    id: item.id, busy, warning, video: item.kind === "Screen recording",
    text: item.kind === "Dictation", cloud: !item.text && item.speech?.provider === "openai"
  };
  // The inline result already explains delivery. Keep distinct errors and folder warnings.
  if (!ui.studio.hidden && ui.statusMessage.textContent === message) ui.statusMessage.hidden = true;
  ui.resultDescription.textContent = message;
  ui.lastResult.classList.toggle("warning", warning);
  renderCopyActions(ui.lastResult, choices, copyResult);
  setOverlayState({ visible: true, phase: "copied", message, choices });
}

// Dismissing the panel leaves saved recordings and transcript history alone.
function forgetResult() {
  if (!lastResult) return;
  lastResult = null;
  renderUpdate();
  ui.lastResult.hidden = true;
  ui.resultDescription.textContent = "";
  setOverlayState({ visible: false, phase: "idle" });
}

// Only an explicit text request can run speech recognition for an audio-first dictation.
async function transcribeResult(item) {
  const samples = await item.audio();
  if (item !== lastResult) return;
  const { provider, local } = item.speech;
  const take = provider === "local" ? { provider, local, pcmSamples: samples.buffer, sampleRate: 16000 }
    : { provider, requestText: true, samples };
  const response = await withTimeout(api.transcribeAudio(take), TRANSCRIBE_TIMEOUT_MS, "Transcription timed out.");
  if (item !== lastResult) return;
  item.text = response?.text?.trim();
  if (!item.text) throw new Error("No speech detected. Copy the audio to keep it.");
  appendTranscriptHistoryEntry(item.text, "dictation").catch(() => {});
}

// Alternative choices copy only. Reuse existing text and the same saved file in either order.
async function copyResult({ id, output }) {
  const item = lastResult;
  if (!item || item.id !== id || item.busy || ui.confirm.open) return;
  if (fileAction) return setStatus("Finish changing recording settings first.");
  const text = output === "text";
  const path = output === "path";
  if (text ? item.kind !== "Dictation" : !path && output !== "file") return;
  showResult(text && !item.text ? "Transcribing…" : "Copying…", false, true);
  try {
    let fallback;
    if (text) {
      if (!item.text) {
        // Protect the speech model just as we do when Stop requests text immediately.
        isTranscribing = true;
        syncModeButtons();
        try {
          await transcribeResult(item);
        } finally {
          isTranscribing = false;
          syncModeButtons();
        }
      }
      if (item !== lastResult) return;
      await api.copyTranscript(item.text);
    } else if (item.fileId) {
      await api.copyRecording(item.fileId, output);
    } else {
      const samples = await item.audio();
      if (item !== lastResult) return;
      if (fileAction) throw new Error("Finish changing recording settings first.");
      // Reserve file delivery just like a normal Stop while the encoder owns the samples.
      fileAction = "audio";
      syncModeButtons();
      let saved;
      try {
        saved = await api.saveAudio(samples, output);
      } finally {
        fileAction = "";
        syncModeButtons();
      }
      item.fileId = saved.fileId;
      if (!saved.copied) throw new Error("Audio saved. Clipboard busy, try again.");
      fallback = saved.fallback;
    }
    if (item !== lastResult) return;
    // Only a pending dictation transcript still needs the samples once a file exists.
    if (item.fileId && (item.text || item.kind !== "Dictation")) item.audio = null;
    const format = text ? "Text" : path ? "Full path" : item.kind === "Screen recording" ? "Video file" : "Audio file";
    showResult((fallback ? "Saved in default folder. " : "") + format + " copied.");
  } catch (error) {
    if (item !== lastResult) return;
    const message = toErrorMessage(error, "Couldn’t copy. Try again.");
    setStatus(message, "error");
    showResult(message, true);
  }
}

api.onCopyResult(copyResult);
ui.forgetResult.onclick = forgetResult;
