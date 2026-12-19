// Both windows use identical, keyboard-labelled actions. Update in place to keep focus.
function renderCopyActions(panel, choices, onCopy) {
  const row = panel.querySelector(".copy-actions");
  if (!row.childElementCount) {
    row.innerHTML = '<span>Copy</span><button data-output="text"></button>' +
      '<button data-output="file"></button><button data-output="path">Full path</button>';
  }
  const text = row.querySelector('[data-output="text"]');
  text.hidden = !choices.text;
  text.textContent = choices.cloud ? "Text via OpenAI" : "Text";
  text.title = choices.cloud ? "Send this recording to OpenAI for transcription and copy the text" : "Copy text";
  row.querySelector('[data-output="file"]').textContent = choices.video ? "Video file" : "Audio file";
  for (const button of row.querySelectorAll("button")) {
    // Native disabled buttons lose keyboard focus during a slow save.
    button.ariaDisabled = String(choices.busy);
    button.setAttribute("aria-label", "Copy " + button.textContent);
    button.onclick = choices.busy ? null : () => onCopy({ id: choices.id, output: button.dataset.output });
  }
}
