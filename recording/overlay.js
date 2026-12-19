const panel = document.querySelector("main");
const label = document.getElementById("overlayLabel");
const hint = document.querySelector("small");
const actions = panel.querySelector(".copy-actions");
const dismiss = document.getElementById("dismiss");
dismiss.onclick = window.overlayAPI.hide;
const clock = document.querySelector("time");
const icon = document.querySelector("use");
const pauseButton = document.getElementById("pause");
let startedAt = 0;
let pausedAt = 0;
pauseButton.onclick = () => window.overlayAPI.setPaused(startedAt, !pausedAt);
let timer;
let hideTimer;

// Keep the copy choices open while the pointer is over them or a request is running.
function scheduleHide() {
  clearTimeout(hideTimer);
  if (!panel.hidden && !actions.hidden && !actions.querySelector("[aria-disabled=true]") && !panel.matches(":hover")) {
    hideTimer = setTimeout(window.overlayAPI.hide, 7500);
  }
}
panel.onpointerenter = panel.onpointerleave = scheduleHide;

// After Resume update on the next whole second of recorded audio, even mid-second.
function tick() {
  const elapsed = Math.max(0, (pausedAt || Date.now()) - startedAt);
  const seconds = Math.floor(elapsed / 1000);
  clock.textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
  if (!pausedAt) timer = setTimeout(tick, 1000 - elapsed % 1000);
}

// Update the audio level without relaying out the text on each microphone frame.
window.overlayAPI.onState(({ visible, phase, level, mode, message, choices, output, controlAvailable, startedAt: start, pausedAt: pause }) => {
  clearTimeout(hideTimer);
  panel.hidden = !visible;
  const timed = visible && phase === "listening" && Boolean(start);
  if ((!timed || pause || startedAt !== start) && timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!visible) return;
  if (timed && !timer) {
    startedAt = start;
    pausedAt = pause;
    tick();
    const action = pause ? "Resume recording" : "Pause recording";
    pauseButton.title = action;
    pauseButton.setAttribute("aria-label", action);
    pauseButton.querySelector("use").setAttribute("href", "icons.svg#" + (pause ? "resume" : "pause"));
  }
  clock.hidden = pauseButton.hidden = !timed;
  document.body.classList.toggle("listening", timed);
  panel.classList.toggle("paused", Boolean(timed && pause));
  panel.style.setProperty("--level", String(pause ? 0 : level));
  actions.hidden = dismiss.hidden = !choices;
  document.body.classList.toggle("result", Boolean(choices));
  panel.classList.toggle("warning", Boolean(choices?.warning));
  if (choices) {
    renderCopyActions(panel, choices, window.overlayAPI.copy);
    scheduleHide();
  }
  let text = message;
  let detail = "";
  if (phase === "listening") {
    text = { email: "Email", general: "Ask AI", audio: "Voice note" }[mode] || "Listening";
    if (pause) text = "Paused";
    if (mode === "audio") detail = "Stop to save audio";
    if (mode === "dictation" && (output === "file" || output === "path")) {
      detail = output === "file" ? "Audio file on Stop" : "Full audio path on Stop";
    } else if (mode === "dictation" && controlAvailable != null) {
      detail = controlAvailable ? "Ctrl for a voice note" : "Voice note via menu";
    }
  } else if (phase === "cancel_confirm") {
    text = "Discard recording?";
    detail = "Enter to discard · Esc to keep";
  } else if (phase === "saving") text = "Saving…";
  else if (phase === "transcribing") text = "Transcribing…";
  if (panel.dataset.phase !== phase) {
    panel.dataset.phase = phase;
  }
  const symbol = phase === "copied" && !choices?.warning ? "icons.svg#check" : "icons.svg#close";
  if (icon.getAttribute("href") !== symbol) icon.setAttribute("href", symbol);
  if (panel.dataset.mode !== mode) panel.dataset.mode = mode || "";
  if (label.textContent !== text) label.textContent = text;
  if (hint.textContent !== detail) hint.textContent = detail;
});
