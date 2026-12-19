const transcript = document.getElementById("transcript");
const message = document.getElementById("status");
const api = window.fallbackAPI;
let confirmTimer;

// Dismiss the keyboard prompt whenever another action takes precedence.
function clearPrompt() {
  clearTimeout(confirmTimer);
  confirmTimer = null;
  message.textContent = "Esc for close options";
}

// Keep the most recent addition visible.
function update(text) {
  clearPrompt();
  transcript.value = text || "";
  transcript.scrollTop = transcript.scrollHeight;
}

document.getElementById("copyButton").onclick = async () => {
  if (!transcript.value.trim()) return;
  clearPrompt();
  const result = await api.copyTranscript(transcript.value).catch(() => null);
  message.textContent = result?.copied ? "Copied" : "Couldn’t copy. Select the text to copy it manually.";
};
document.getElementById("closeButton").onclick = () => api.closeWindow();

// Escape then Enter closes the transcript. A second Escape leaves it open.
window.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    event.preventDefault();
    if (confirmTimer) return clearPrompt();
    message.textContent = "Enter to close · Esc to keep";
    confirmTimer = setTimeout(clearPrompt, 3500);
  } else if (event.key === "Enter" && confirmTimer) {
    event.preventDefault();
    api.closeWindow();
  }
});

api.onTranscriptUpdated(update);
api.getTranscript().then(result => {
  if (!transcript.value) update(result?.text);
}).catch(() => {
  if (!transcript.value) message.textContent = "Couldn’t load the transcript.";
});
