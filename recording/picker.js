const api = window.capture;
const screens = document.getElementById("screens");
const notice = document.getElementById("notice");
const message = document.getElementById("message");
const permission = document.getElementById("permission");
const retry = document.getElementById("retry");
const summary = document.getElementById("summary");
const mic = document.getElementById("mic");
const systemAudio = document.getElementById("system");
const start = document.getElementById("start");
const preview = document.getElementById("preview");
const previewImage = document.getElementById("previewImage");
const elapsed = document.getElementById("elapsed");
const pauseButton = document.getElementById("pause");
const pausedNotice = document.getElementById("pausedNotice");
const selected = new Set();
const cards = new Map();
let refreshing;
let firstLoad = true;
let starting = false;
let options;

// Retain keyboard focus and selection while the preview images refresh.
function showScreens(sources) {
  for (const [id, card] of cards) {
    if (sources.some(source => source.id === id)) continue;
    card.remove();
    cards.delete(id);
    selected.delete(id);
  }
  if (firstLoad && sources.length === 1) selected.add(sources[0].id);
  if (sources.length) firstLoad = false;
  for (const source of sources) {
    const { id, name } = source;
    let card = cards.get(id);
    if (!card) {
      card = document.createElement("button");
      card.className = "screen";
      card.innerHTML = '<img alt=""><span class="caption"><strong></strong><small></small></span>';
      card.addEventListener("click", () => {
        if (selected.has(id)) selected.delete(id);
        else selected.add(id);
        updateSelection();
      });
      cards.set(id, card);
      screens.append(card);
    }
    card.querySelector("strong").textContent = name;
    card.querySelector("small").textContent = source.resolution;
    card.title = source.primary ? `${name} (main display)` : name;
    const image = card.querySelector("img");
    if (source.image) image.src = source.image;
    else {
      image.removeAttribute("src");
      image.alt = "Preview unavailable";
    }
  }
  updateSelection();
}

// Do not start a recording until at least one screen has been selected.
function updateSelection() {
  for (const [id, card] of cards) {
    card.setAttribute("aria-pressed", String(selected.has(id)));
    card.disabled = starting;
  }
  const count = selected.size;
  summary.textContent = count > 1 ? `${count} screens in one video` : count ? "1 screen selected" : "Choose a screen";
  mic.disabled = starting;
  systemAudio.disabled = starting || !options.supportsSystemAudio;
  start.disabled = starting || !count || mic.selectedOptions[0]?.disabled;
  start.textContent = starting ? "Starting…" : "Start recording";
}

// Present permission or device failures in the picker, with a way to correct them.
function showError(text, stage) {
  notice.hidden = false;
  notice.className = "error";
  message.textContent = text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "");
  retry.hidden = stage !== "screen";
  permission.hidden = !options?.mac || !["screen", "sound"].includes(stage);
}

// Fetch small JPEG thumbnails only while the user is actively viewing the screen chooser.
async function refreshPreviews() {
  clearTimeout(refreshing);
  if (starting || !shown) return;
  try {
    const sources = await api.previews();
    if (starting) return;
    if (!sources.length) throw new Error("No screens found. Check screen recording permission and try again.");
    if (!retry.hidden || !notice.classList.contains("error")) notice.hidden = true;
    showScreens(sources);
    if (shown) refreshing = setTimeout(refreshPreviews, 2000);
  } catch (error) {
    if (starting) return;
    showScreens([]);
    showError(error.message, "screen");
  }
}

// The saved microphone is a default. Overrides here apply to this video only.
async function loadMicrophones(preferred) {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const inputs = devices.filter(device => device.kind === "audioinput" && device.deviceId && device.deviceId !== "default");
  mic.options.length = 2;
  inputs.forEach((device, i) => mic.add(new Option(device.label || `Microphone ${i + 1}`, device.deviceId)));
  mic.value = preferred;
  if (mic.selectedIndex < 0) {
    mic.add(new Option("Microphone unavailable — choose another", preferred, true, true));
    mic.selectedOptions[0].disabled = true;
  }
  updateSelection();
}

// The same controls drive the Web Audio graph and the native mixer. Disabled inputs
// never get re-enabled by moving a fader.
function bindFader(id, enabled, onGain) {
  const slider = document.getElementById(id);
  const value = slider.nextElementSibling;
  const bar = slider.parentElement.querySelector(".meter i");
  slider.disabled = !enabled;
  slider.value = enabled ? "100" : "0";
  slider.oninput = () => {
    value.textContent = enabled ? slider.value + "%" : "Off";
    slider.setAttribute("aria-valuetext", value.textContent);
    if (enabled) onGain(slider.valueAsNumber / 100);
  };
  slider.oninput();
  let last = 0;
  let updated = 0;
  return level => {
    // Show peaks immediately, then let the meter fall over about a quarter second.
    const now = performance.now();
    const rounded = Math.round(Math.max(level, last - (now - updated) / 250) * 1000) / 1000;
    updated = now;
    if (last === rounded) return;
    last = rounded;
    bar.style.transform = "scaleX(" + rounded + ")";
  };
}

// Adjust the recorded mix independently of the speakers. Read the last 48 dB after gain.
function connectFader(id, track, destination) {
  if (!track) {
    bindFader(id, false);
    return;
  }
  const context = destination.context;
  const gain = context.createGain();
  const meter = context.createAnalyser();
  meter.fftSize = 2048;
  const samples = new Float32Array(meter.fftSize);
  context.createMediaStreamSource(new MediaStream([track])).connect(gain).connect(meter).connect(destination);
  const display = bindFader(id, true, value => gain.gain.setTargetAtTime(value, context.currentTime, 0.01));
  return () => {
    meter.getFloatTimeDomainData(samples);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    display(Math.max(0, Math.min(1, 1 + 20 * Math.log10(peak) / 48)));
  };
}

// Only request small previews from the native recorder, at most four times per second.
function nativeMeters() {
  const gains = [mic.value === "off" ? 0 : 1, systemAudio.checked ? 1 : 0];
  const [voice, system] = ["micGain", "systemGain"].map((id, i) => bindFader(id, gains[i], gain => {
    gains[i] = gain;
    api.setNativeGains(...gains);
  }));
  let nextPreview = 0;
  return async () => {
    const now = performance.now();
    const wantPreview = now >= nextPreview;
    if (wantPreview) nextPreview = now + 250;
    const state = await api.nativeMonitorTick(wantPreview);
    if (!shown || !pausedNotice.hidden) return;
    if (state.preview) previewImage.src = state.preview;
    voice(state.micLevel || 0);
    system(state.systemLevel || 0);
  };
}

let activeMonitor;
let shown = false;

// Hide detaches the preview and stops all meter and UI timers without pausing capture.
function showMonitor(track, meters, recorder) {
  let started = performance.now();
  const stream = track && new MediaStream([track]);
  const poll = track ? () => meters.forEach(read => read?.()) : nativeMeters();
  let paused = false;
  let timer;
  let pending = false;
  let last = -1;
  preview.hidden = !track;
  previewImage.hidden = Boolean(track);
  document.body.classList.add("live");

  function showTime(ms) {
    const seconds = Math.floor(ms / 1000);
    if (seconds !== last) {
      last = seconds;
      elapsed.textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
    }
  }

  async function tick() {
    showTime(performance.now() - started);
    if (pending) return;
    pending = true;
    try {
      await poll();
    } catch {
      // The window can close while the last preview is in flight.
    } finally {
      pending = false;
    }
  }
  activeMonitor = visible => {
    clearInterval(timer);
    if (stream) preview.srcObject = visible && !paused ? stream : null;
    if (visible && !paused) {
      void tick();
      timer = setInterval(tick, 1000 / 30);
    }
  };
  pauseButton.onclick = () => api.setPaused(!paused);
  api.onPaused((next, duration) => {
    if (!activeMonitor || recorder?.state === "inactive") return;
    paused = next;
    if (recorder) {
      if (paused) recorder.pause();
      else recorder.resume();
    }
    started = performance.now() - duration;
    showTime(duration);
    pausedNotice.hidden = !paused;
    document.body.classList.toggle("paused", paused);
    pauseButton.querySelector("span").textContent = paused ? "Resume" : "Pause";
    pauseButton.querySelector("use").setAttribute("href", "../ui/icons.svg#" + (paused ? "resume" : "pause"));
    activeMonitor(shown);
  });
  activeMonitor(shown);
}

// Give each selected display its own stream and request system audio exactly once.
async function record() {
  if (starting || !selected.size) return;
  starting = true;
  clearTimeout(refreshing);
  notice.hidden = true;
  updateSelection();

  const ids = [...cards.keys()].filter(id => selected.has(id));

  const inputs = [];
  let mix;
  let composite;
  let stage = "recorder";

  // On denial, cancellation or stop, release every acquired device, including partial starts.
  function release() {
    activeMonitor?.(false);
    activeMonitor = null;
    for (const stream of inputs) stream.getTracks().forEach(track => track.stop());
    composite?.stop();
    if (mix) void mix.close();
  }

  try {
    if (options.nativeCapture) {
      const started = await api.startNative({
        ids, systemAudio: systemAudio.checked, mic: mic.value, micLabel: mic.selectedOptions[0]?.textContent || ""
      });
      if (started) {
        showMonitor();
        return;
      }
    }
    const hasAudio = systemAudio.checked || mic.value !== "off";
    const format = await selectRecordingFormat({ hasAudio, screenCount: ids.length });
    const { width, height, fps, videoBitsPerSecond } = format.profile;
    stage = "screen";
    await api.select(ids, systemAudio.checked);
    for (let i = 0; i < ids.length; i++) {
      const display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: fps, max: fps }, width: { max: width }, height: { max: height } },
        audio: i === 0 && systemAudio.checked && { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });
      inputs.push(display);
    }
    const computer = systemAudio.checked && inputs[0].getAudioTracks().find(track => track.readyState === "live");
    if (systemAudio.checked && !computer) {
      stage = "sound";
      throw new Error(options.mac
        ? "Allow System Audio Recording in System Settings or turn off System audio."
        : "System audio is unavailable. Check recording permission or turn off System audio.");
    }
    const displays = inputs.map(stream => {
      const track = stream.getVideoTracks()[0];
      if (track && "contentHint" in track) track.contentHint = "detail";
      return track;
    });
    let microphone;
    if (mic.value !== "off") {
      stage = "mic";
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: mic.value ? { deviceId: { exact: mic.value } } : true
      });
      inputs.push(stream);
      [microphone] = stream.getAudioTracks();
      if (!microphone) throw new Error("Microphone unavailable.");
    }
    stage = "recorder";
    // A recording-only clock keeps the mix moving even when the speaker device is asleep.
    if (microphone || computer) mix = new AudioContext({ sinkId: { type: "none" } });
    const destination = mix?.createMediaStreamDestination();
    const meters = [
      connectFader("micGain", microphone, destination),
      connectFader("systemGain", computer, destination)
    ];
    await mix?.resume();
    if (displays.length > 1) {
      composite = await combineScreens(displays, fps);
    }
    const video = composite?.track || displays[0];
    const audioTracks = destination?.stream.getAudioTracks() || [];
    const output = new MediaStream([video, ...audioTracks]);
    const recorder = new MediaRecorder(output, { mimeType: format.mimeType, videoBitsPerSecond });
    if (inputs.some(stream => stream.getTracks().some(track => track.readyState === "ended"))) {
      throw new Error("A recording device disconnected. Check your devices and try again.");
    }
    await api.begin(format.extension);
    showMonitor(video, meters, recorder);
    streamVideo(recorder, inputs, release, composite);
  } catch (error) {
    release();
    starting = false;
    updateSelection();
    const text = stage === "mic" ? "Microphone unavailable. Check permission, choose another input or select Off."
      : stage === "screen" && error.name === "NotAllowedError" ? "Screen capture was denied. Check screen recording permission."
      : error.message;
    showError(text, stage);
    api.show();
    if (shown && stage !== "screen") refreshing = setTimeout(refreshPreviews, 2000);
  }
}

// Serialize writes before acknowledging stop. A long recording must not accumulate in memory.
function streamVideo(recorder, inputs, release, composite) {
  let writes = Promise.resolve();
  let discarded = false;
  let failure = "";
  const stop = () => {
    if (recorder.state !== "inactive") recorder.stop();
  };
  api.onStop(discard => {
    discarded = discard;
    stop();
  });
  for (const input of inputs) {
    for (const track of input.getTracks()) track.addEventListener("ended", stop);
  }
  recorder.ondataavailable = ({ data }) => {
    if (discarded || !data.size || failure) return;
    writes = writes.then(async () => {
      if (!discarded && !failure) await api.append(await data.arrayBuffer());
    }).catch(() => {
      failure = "Could not write the recording. Check free space and folder permissions.";
      stop();
    });
  };
  recorder.onerror = () => {
    failure = "The video encoder stopped. Try recording fewer screens.";
    stop();
  };
  recorder.onstop = async () => {
    release();
    await writes;
    api.finish(discarded ? "cancelled" : failure ? "error" : "saved", failure);
  };
  try {
    recorder.start(2500);
    composite?.start(recorder, () => { failure = "Could not combine the displays."; stop(); });
    api.started();
  } catch (error) {
    release();
    api.finish("error", error.message);
  }
}

api.onVisibility(visible => {
  shown = visible;
  if (activeMonitor) activeMonitor(visible);
  else if (!starting && visible) void refreshPreviews();
  else clearTimeout(refreshing);
});

start.addEventListener("click", record);
document.getElementById("hide").addEventListener("click", () => api.hide());
document.getElementById("stop").addEventListener("click", () => api.stop());
retry.addEventListener("click", refreshPreviews);
permission.addEventListener("click", () => api.openSettings());
document.getElementById("cancel").addEventListener("click", () => api.finish("cancelled"));
document.addEventListener("keydown", event => {
  if (starting || event.isComposing) return;
  if (event.key === "Escape") {
    api.finish("cancelled");
    return;
  }
  // Enter starts the take after selecting a card. Space still toggles the card.
  if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    const active = document.activeElement;
    if (active && (active.tagName === "SELECT" || ["cancel", "retry", "permission"].includes(active.id))) {
      return;
    }
    if (!start.disabled) {
      event.preventDefault();
      void record();
    }
  }
});
mic.addEventListener("change", updateSelection);
navigator.mediaDevices.addEventListener("devicechange", () => {
  if (!starting && options) void loadMicrophones(mic.value);
});

// Start with the current settings and a fresh set of local previews.
async function initializePicker() {
  options = await api.options();
  systemAudio.checked = options.supportsSystemAudio;
  if (options.mac) {
    document.querySelector("header p").textContent =
      "Choose one or more screens. Stop with the same shortcut or the menu bar icon.";
  }
  if (!options.supportsSystemAudio) {
    document.getElementById("systemLabel").title = "System audio requires macOS 13 or later.";
  }
  await loadMicrophones(options.microphone);
}

initializePicker().catch(error => showError(error.message)).finally(api.show);
