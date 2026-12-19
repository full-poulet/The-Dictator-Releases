// History contains the five most recent original transcripts, including the input to AI writing.
let transcriptHistoryItems = [];

// Show relative times at a glance and the full timestamp on hover.
function elapsedLabel(seconds) {
  if (seconds < 60) return "Just now";
  const [length, unit] = seconds < 3600 ? [60, "min"] : seconds < 86400 ? [3600, "hour"] : [86400, "day"];
  const number = Math.floor(seconds / length);
  return number + " " + unit + (unit !== "min" && number !== 1 ? "s" : "") + " ago";
}

// Only static markup and fixed icon names go into HTML. Dictation and folder names stay literal.
function transcriptRow(entry) {
  const mode = modes[entry.mode] || modes.dictation;
  const row = document.createElement("article");
  row.innerHTML = '<span class="chip"><svg aria-hidden="true"><use/></svg></span>' +
    '<button class="excerpt" aria-expanded="false" title="Expand transcript" dir="auto"></button><time></time>' +
    '<button data-copy title="Copy transcript"><svg aria-hidden="true"><use href="icons.svg#copy"/></svg></button>';
  const chip = row.querySelector(".chip");
  chip.classList.toggle("blue", entry.mode === "email");
  chip.classList.toggle("pink", entry.mode === "general");
  chip.title = mode.name;
  chip.querySelector("use").setAttribute("href", "icons.svg#" + mode.icon);
  const excerpt = row.querySelector(".excerpt");
  excerpt.textContent = entry.text;
  excerpt.onclick = () => {
    const open = excerpt.getAttribute("aria-expanded") === "true";
    excerpt.setAttribute("aria-expanded", String(!open));
    excerpt.title = open ? "Expand transcript" : "Collapse transcript";
  };
  const time = row.querySelector("time");
  const date = new Date(entry.createdAt);
  time.dateTime = date.toISOString();
  time.title = date.toLocaleString();
  time.textContent = elapsedLabel((Date.now() - date.getTime()) / 1000);
  const copy = row.querySelector("[data-copy]");
  copy.setAttribute("aria-label", "Copy " + mode.name + " transcript from " + time.title);
  copy.onclick = async () => {
    try {
      await api.copyTranscript(entry.text);
      copy.classList.add("copied");
      copy.querySelector("use").setAttribute("href", "icons.svg#check");
      setStatus("Transcript copied.");
      setTimeout(() => {
        copy.classList.remove("copied");
        copy.querySelector("use").setAttribute("href", "icons.svg#copy");
      }, 1600);
    } catch {
      setStatus("Couldn’t copy. Expand the transcript and select the text to copy it manually.", "error");
    }
  };
  return row;
}

// Keep a search in Transcripts independent of the recent items on the Studio page.
function renderHistory() {
  const query = ui.search.value.trim().toLocaleLowerCase();
  const results = transcriptHistoryItems.filter(item => item.text.toLocaleLowerCase().includes(query));
  ui.clearTranscriptHistory.disabled = !transcriptHistoryItems.length;
  ui.recent.replaceChildren(...transcriptHistoryItems.slice(0, 3).map(transcriptRow));
  ui.historyList.replaceChildren(...results.map(transcriptRow));
  if (!transcriptHistoryItems.length) {
    ui.recent.innerHTML = '<div class="empty"><svg aria-hidden="true"><use href="icons.svg#history"/></svg>' +
      '<b>No transcripts yet</b><p>Dictate a few words to see them here. Voice notes and screen recordings go to your folders.</p></div>';
    ui.historyList.replaceChildren(ui.recent.firstElementChild.cloneNode(true));
  } else if (!results.length) {
    ui.historyList.innerHTML = '<div class="empty"><b>No matches</b><p>Try another word or clear the search.</p></div>';
  }
}

// Serialize changes with settings writes, which share the same local file.
async function updateHistory(request) {
  const { items } = await queueWrite(request);
  transcriptHistoryItems = items;
  renderHistory();
}

// Keep the original words even if the subsequent writing step fails.
function appendTranscriptHistoryEntry(text, mode) {
  return updateHistory(() => api.appendTranscriptHistory(text, mode));
}

ui.search.oninput = renderHistory;
ui.clearTranscriptHistory.onclick = async () => {
  if (!await confirmRemoval("Clear transcript history?", "This removes the saved transcripts on this device. Your audio and video files will stay in their folders.", "Clear history")) return;
  try {
    ui.search.value = "";
    await updateHistory(api.clearTranscriptHistory);
    if (lastResult?.kind === "Dictation") forgetResult();
    setStatus("History cleared.");
  } catch {
    setStatus("Couldn’t clear transcript history.", "error");
  }
};
