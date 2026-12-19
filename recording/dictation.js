// Shared by the Mac and Windows Studio windows. Only one take may own the microphone.
let stream = null;
let mediaRecorder = null;
let isStartingRecording = false;
let stopAfterStart = false;
let isRecording = false;
let isPaused = false;
let isTranscribing = false;
let currentRecordingSource = "button";
let currentRecordingMode = "dictation";
let currentOutput = "text";
let currentSpeech;
let noteSettings;
let shortcutTargetPid = null;
let smoothedVoiceLevel = 0;
let lastLevel = -1;

let wasActive = false;
let overlayTimer;

// A new recording supersedes the previous receipt or error, including its timer.
function setOverlayState(state, duration) {
  clearTimeout(overlayTimer);
  window.dictatorAPI.setOverlayState(state);
  if (duration) {
    overlayTimer = setTimeout(() => setOverlayState({ visible: false, phase: "idle", level: 0 }), duration);
  }
}

// Keep the cause visible alongside copy and retry actions when a take can be recovered.
function showShortcutOverlayError(message, recovery) {
  const content = toErrorMessage(message, "Dictation error.");
  window.dictatorAPI.showTrayBalloon?.("The Dictator: Dictation Error", content);
  setStatus(content, "error");
  if (recovery) presentResult(recovery, content, true);
  else setOverlayState({ visible: true, phase: "error", level: 0, message: content }, 2600);
}

// Keep the renderer awake only from opening the microphone to delivering the result.
function syncModeButtons() {
  const active = isStartingRecording || Boolean(mediaRecorder) || isTranscribing || fileAction === "audio";
  if (active !== wasActive) {
    wasActive = active;
    const warm = isStartingRecording && currentSpeech?.provider === "local" && currentOutput === "text" && currentRecordingMode !== "audio";
    api.microphoneBusy(active, warm ? currentSpeech.local : null, isStartingRecording);
  }
  const inUse = active || fileAction === "video";
  recordingOptions.disabled = !destinations || fileAction === "folder" || fileAction === "settings";
  for (const control of recordingOptions.querySelectorAll("button:not(.open-folder)")) control.disabled = inUse;
  ui.nextTake.hidden = !inUse;
  videoButton.disabled = !destinations || active || Boolean(fileAction && fileAction !== "video");
  renderStudio();
}

// Limit listening updates to 10 per second and skip identical levels.
function updateLevel(samples) {
  if (!isRecording || isPaused) return;
  let energy = 0;
  for (const value of samples) energy += value * value;
  const level = Math.min(1, Math.sqrt(energy / samples.length) * 6.5);
  smoothedVoiceLevel = smoothedVoiceLevel * 0.72 + level * 0.28;
  const rounded = Math.round(smoothedVoiceLevel * 100) / 100;
  if (rounded === lastLevel) return;
  lastLevel = rounded;
  if (visible && !ui.studio.hidden) stage.style.setProperty("--level", String(rounded));
  setOverlayState({ visible: true, phase: "listening", level: rounded });
}

// Release the device before saving a file or waiting for the final transcription.
function stopInputStream() {
  mediaRecorder?.close();
  mediaRecorder = null;
  isPaused = false;
  for (const track of stream?.getTracks() || []) track.stop();
  stream = null;
  smoothedVoiceLevel = 0;
  lastLevel = -1;
  stage.style.removeProperty("--level");
}

// Pin the provider, local model and language to this take even if settings change later.
async function openMicrophoneRecorder(input, audioOnly, local, options) {
  const decode = local && !audioOnly ? (samples, initialPrompt) =>
    window.dictatorAPI.transcribeAudio({
      provider: "local", pcmSamples: samples.buffer, sampleRate: 16000, local: { ...options, initialPrompt }
    }) : null;
  if (local || audioOnly) {
    try {
      return await capturePcm(input, decode, updateLevel, failRecording);
    } catch {
      // Worklet unavailable. Decode the complete WebM locally when the user stops.
    }
  }
  return captureWebm(input, decode, updateLevel, failRecording);
}

// Offer any captured audio for manual recovery. Never transcribe or paste an incomplete take.
function failRecording(message) {
  const audio = mediaRecorder?.bufferedAudio;
  mediaRecorder?.live?.cancel();
  stopInputStream();
  isRecording = false;
  currentRecordingSource = "button";
  currentRecordingMode = "dictation";
  shortcutTargetPid = null;
  api.syncRecordingState(false);
  if (audio) showShortcutOverlayError(message + " Copy before recording again.", { kind: "Partial audio", audio });
  else showShortcutOverlayError(message);
  syncModeButtons();
}

// Open the microphone while the main process finds the target app. A second press during
// startup is a stop request, so even a slow Bluetooth microphone cannot leave us recording.
async function startRecording(source, mode = "dictation") {
  const shortcut = source === "shortcut";
  if (isStartingRecording || isRecording || fileAction || isTranscribing || mediaRecorder) {
    if (shortcut) window.dictatorAPI.syncRecordingState(false);
    return;
  }
  forgetResult();
  currentOutput = mode === "dictation" ? settings.dictationOutput : "text";
  const audioOnly = mode === "audio" || currentOutput !== "text";
  const local = settings.transcriptionProvider === "local";
  const options = { modelId: settings.localModel, language: settings.localLanguage };
  noteSettings = destinations.audio;
  currentSpeech = { provider: settings.transcriptionProvider, local: options };
  isStartingRecording = true;
  stopAfterStart = false;
  currentRecordingSource = source;
  currentRecordingMode = mode;
  shortcutTargetPid = shortcut && !audioOnly ? api.recordingTarget().catch(() => null) : null;
  syncModeButtons();
  try {
    const result = await getRecordingStream();
    stream = result.stream;
    mediaRecorder = await openMicrophoneRecorder(stream, audioOnly, local, options);
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState === "ended") throw new Error("The microphone disconnected.");
    track.onended = () => stopRecording();
    isRecording = true;
    api.syncRecordingState(true, mode, currentOutput);
    if (result.usedDefaultFallback) setStatus("Selected microphone unavailable. Using the system microphone.");
    else setStatus("", "live");
  } catch (error) {
    const denied = ["NotAllowedError", "SecurityError"].includes(error.name);
    if (denied) {
      ui.openMicrophoneSettings.hidden = false;
      ui.micStatus.textContent = "Allow microphone access for The Dictator, then try again.";
      if (!shortcut) visit("preferences");
    }
    failRecording(denied ? ui.micStatus.textContent : toErrorMessage(error, "Could not start recording. Check microphone access."));
  } finally {
    isStartingRecording = false;
    syncModeButtons();
  }
  if (stopAfterStart) stopRecording();
}

// Keep the recorder reserved until its last samples have arrived.
async function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  const asFile = currentRecordingMode === "audio" || currentOutput !== "text";
  setStatus("Stopping recording...", "busy");
  api.syncRecordingState(false);
  setOverlayState({ visible: true, phase: asFile ? "saving" : "transcribing", level: smoothedVoiceLevel });
  syncModeButtons();
  const recorder = mediaRecorder;
  try {
    const result = await recorder.stop(asFile);
    if (recorder !== mediaRecorder) return;
    stopInputStream();
    if (asFile) {
      await saveAudioFile(result);
    } else {
      await handleTranscription(result, currentRecordingSource, currentRecordingMode);
    }
  } catch (error) {
    if (recorder === mediaRecorder) failRecording(toErrorMessage(error, "Could not finish recording."));
  }
}

// Discard queued phrases as well as any audio still in the microphone graph.
function cancelRecordingWithoutTranscription() {
  if (!isRecording) return;
  isRecording = false;
  mediaRecorder.live?.cancel();
  stopInputStream();
  window.dictatorAPI.syncRecordingState(false);
  setOverlayState({ visible: false, phase: "idle", level: 0 });
  currentRecordingSource = "button";
  currentRecordingMode = "dictation";
  shortcutTargetPid = null;
  setStatus("Recording discarded.");
  syncModeButtons();
}

// Select a compressed audio type for the cloud or worklet fallback.
function pickBestMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (const candidate of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return "";
}

// Bound requests while keeping startup, capture and delivery responsive.
function withTimeout(promise, timeoutMs, timeoutMessage) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

// Show the original error without Electron's IPC method and exception prefix.
function toErrorMessage(error, fallbackMessage) {
  const message = error instanceof Error ? error.message : String(error || "");
  return message.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "") || fallbackMessage;
}

// Accessibility controls are present only in the Mac settings window.
function showAccessibilityHelp(message) {
  if (!ui.accessibilityHelp) return;
  ui.accessibilityMessage.textContent = message;
  ui.accessibilityHelp.hidden = !message;
}

// Plain dictation stays local when a local recognizer is selected. Only the two writing modes use AI.
async function formatTextForMode(text, mode) {
  if (mode === "dictation") return text;
  const email = mode === "email";
  const task = email ? "Email drafting" : "General purpose task";
  ui.recordLabel.textContent = email ? "Drafting email…" : "Asking AI…";
  const request = email
    ? window.dictatorAPI.formatEmailText(text, settings.emailSenderName)
    : window.dictatorAPI.formatGeneralPurposeText(text);
  const result = await withTimeout(request, EMAIL_FORMAT_TIMEOUT_MS, task + " timed out.");
  if (!result?.text?.trim()) throw new Error(task + " returned no text.");
  return result.text.trim();
}

// Keep the completed text available for another copy even if the clipboard is busy.
async function showTranscript(text, label, copy = true) {
  const windowResult = await api.showFallbackTranscript(text).catch(() => null);
  const shown = windowResult?.shown;
  if (!copy && shown) return { message: label + " opened." };
  const result = await api.copyTranscript(text).catch(() => null);
  if (result?.copied) return { message: label + (shown ? " opened and copied." : " copied.") };
  return {
    message: shown ? "Clipboard busy. " + label + " opened." : "Couldn’t open or copy. Check Transcripts.",
    warning: true
  };
}

// With no external target, use Studio's copy behavior. A failed paste keeps the previous clipboard.
async function deliverTextToShortcutTarget(text, mode, raw = false) {
  const label = raw ? "Raw transcript" : mode === "email" ? "Email draft" : mode === "general" ? "Result" : "Transcript";
  let failure = "";
  try {
    const result = await window.dictatorAPI.pasteTextToTargetApp(text, await shortcutTargetPid);
    if (result?.pasted) {
      showAccessibilityHelp("");
      return { message: label + " pasted." };
    }
    if (result?.reason === "no_target") return showTranscript(text, label);
    failure = "Couldn’t paste into the original app.";
  } catch (error) {
    failure = toErrorMessage(error, "Could not paste.");
    if (/accessibility|assistive access/i.test(failure)) {
      failure = "Allow Accessibility to paste.";
      showAccessibilityHelp("Enable Accessibility for The Dictator in System Settings.");
      window.dictatorAPI.showAccessibilityFailureNotification?.().catch(() => {});
    }
  }
  const recovery = await showTranscript(text, label, raw);
  return { message: failure + " " + recovery.message, warning: true };
}

// Retry failed phrases before delivery. Keep the original words available if AI formatting fails.
async function handleTranscription(recording, source, mode) {
  const shortcut = source === "shortcut";
  isTranscribing = true;
  syncModeButtons();
  setStatus("Transcribing audio…", "busy");
  try {
    if (recording.tooShort) throw new Error("Recording too short. Try dictating for a bit longer.");
    await saveSettingsQueue;
    const result = await withTimeout(recording.transcribe(), TRANSCRIBE_TIMEOUT_MS, "Transcription timed out. Please try again.");
    const text = result?.text?.trim();
    if (!text) throw new Error("Transcription returned no text.");
    appendTranscriptHistoryEntry(text, mode).catch(() => {});

    let output = text;
    let warning = "";
    try {
      output = await formatTextForMode(text, mode);
    } catch (error) {
      warning = toErrorMessage(error, "Formatting failed.");
    }
    const delivery = shortcut
      ? await deliverTextToShortcutTarget(output, mode, Boolean(warning))
      : await showTranscript(output, warning ? "Raw transcript" : "Result");
    if (warning || (mode !== "dictation" && delivery.warning)) {
      showShortcutOverlayError(warning ? warning + " " + delivery.message : delivery.message);
    } else {
      setStatus(delivery.message, delivery.warning ? "error" : "idle");
      if (mode === "dictation") {
        presentResult({ kind: "Dictation", text: output, audio: recording.audio }, delivery.message, delivery.warning);
      } else {
        setOverlayState({ visible: false, phase: "idle", level: 0 });
      }
    }
  } catch (error) {
    const message = toErrorMessage(error, "Failed to transcribe.");
    const recovery = mode === "dictation" && !recording.tooShort
      ? { kind: "Dictation", audio: recording.audio, speech: currentSpeech } : null;
    showShortcutOverlayError(message, recovery);
  } finally {
    shortcutTargetPid = null;
    currentRecordingSource = "button";
    currentRecordingMode = "dictation";
    isTranscribing = false;
    syncModeButtons();
  }
}
