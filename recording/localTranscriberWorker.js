const os = require("os");
const path = require("path");

const WHISPER_MAX_CHUNK_SECONDS = 28;
const WHISPER_SEARCH_WINDOW_SECONDS = 4;

let loadedKey = "";
let recognizer = null;
let detector;
let onnxRuntime;

// Let Windows schedule microphone capture ahead of this CPU-intensive worker.
if (process.platform === "win32") {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Keep dictation available if Windows denies a priority change.
  }
}

// Keep the bundled DLL loaded for this worker's lifetime so Windows 11 cannot
// bind Sherpa to an incompatible copy of onnxruntime.dll from System32.
function loadSherpa() {
  const modules = process.env.DICTATOR_MODULES;
  if (process.platform === "win32" && !onnxRuntime) {
    const koffi = require(path.join(modules, "koffi"));
    onnxRuntime = koffi.load(path.join(modules, `sherpa-onnx-win-${process.arch}`, "onnxruntime.dll"));
  }
  return require(path.join(modules, "sherpa-onnx-node"));
}

// Check each new Whisper section independently. Long pauses and keyboard sounds
// can otherwise make Whisper repeat its prompt or invent words in an empty section.
function containsSpeech(samples) {
  if (!detector) {
    const { Vad } = loadSherpa();
    detector = new Vad({
      sileroVad: { model: path.join(__dirname, "silero_vad.onnx"), threshold: 0.4, minSpeechDuration: 0.08 },
      sampleRate: 16000, numThreads: 1
    }, 30);
  }
  detector.reset();
  for (let i = 0; i < samples.length; i += 1600) {
    detector.acceptWaveform(samples.slice(i, i + 1600));
    if (detector.isDetected()) return true;
  }
  detector.flush();
  return !detector.isEmpty();
}

// Respect CPU limits and keep both threads on a two-processor machine.
function recommendedNumThreads() {
  return Math.min(8, Math.round(os.availableParallelism() * 0.75));
}

// Builds the sherpa-onnx OfflineRecognizer configuration for either Whisper or Parakeet models.
function buildRecognizerConfig(model, language) {
  const numThreads = recommendedNumThreads();
  const tokensPath = path.join(model.dir, model.files.tokens);

  if (model.type === "whisper") {
    return {
      featConfig: {
        sampleRate: 16000,
        featureDim: 80
      },
      modelConfig: {
        whisper: {
          encoder: path.join(model.dir, model.files.encoder),
          decoder: path.join(model.dir, model.files.decoder),
          language: typeof language === "string" ? language : "",
          task: "transcribe",
          tailPaddings: -1
        },
        tokens: tokensPath,
        numThreads,
        debug: 0,
        provider: "cpu"
      }
    };
  }

  if (model.type === "nemo_transducer") {
    return {
      featConfig: {
        sampleRate: 16000,
        featureDim: 80
      },
      modelConfig: {
        transducer: {
          encoder: path.join(model.dir, model.files.encoder),
          decoder: path.join(model.dir, model.files.decoder),
          joiner: path.join(model.dir, model.files.joiner)
        },
        tokens: tokensPath,
        numThreads,
        debug: 0,
        provider: "cpu",
        modelType: "nemo_transducer"
      }
    };
  }

  throw new Error(`Unsupported local model type "${model.type}".`);
}

// Loads or reuses the warm OfflineRecognizer for the requested CPU ONNX model and language setting.
async function ensureRecognizer(model, language) {
  const key = `${model.id}:${model.dir}:${language || ""}`;
  if (recognizer && loadedKey === key) {
    return recognizer;
  }

  recognizer = null;
  loadedKey = "";
  const config = buildRecognizerConfig(model, language);
  recognizer = await loadSherpa().OfflineRecognizer.createAsync(config);
  loadedKey = key;
  return recognizer;
}

// Splits long audio for Whisper (~30s encoder cap) at the quietest pause near each boundary.
function splitSamplesForWhisper(samples, sampleRate) {
  const maxChunkSamples = WHISPER_MAX_CHUNK_SECONDS * sampleRate;
  if (samples.length <= maxChunkSamples) {
    return [samples];
  }

  const searchWindow = WHISPER_SEARCH_WINDOW_SECONDS * sampleRate;
  const energyWindow = Math.max(1, Math.floor(0.05 * sampleRate)); // 50 ms
  const chunks = [];
  let offset = 0;

  while (offset < samples.length) {
    const remaining = samples.length - offset;
    if (remaining <= maxChunkSamples) {
      chunks.push(samples.subarray(offset));
      break;
    }

    const idealEnd = offset + maxChunkSamples;
    const searchStart = Math.max(offset + Math.floor(maxChunkSamples * 0.5), idealEnd - searchWindow);
    let bestSplit = idealEnd;
    let lowestEnergy = Infinity;

    for (let pos = searchStart; pos + energyWindow <= idealEnd; pos += energyWindow) {
      let sumSq = 0;
      for (let i = pos; i < pos + energyWindow; i++) {
        const s = samples[i];
        sumSq += s * s;
      }
      if (sumSq < lowestEnergy) {
        lowestEnergy = sumSq;
        bestSplit = pos + Math.floor(energyWindow / 2);
      }
    }

    chunks.push(samples.subarray(offset, bestSplit));
    offset = bestSplit;
  }

  return chunks;
}

// Removes common non-speech Whisper artifacts and collapses extra whitespace.
function cleanTranscriptText(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  return raw
    .replace(/\[(?:BLANK_AUDIO|SILENCE|NO_SPEECH)\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Ensures a Float32Array owns a standalone full ArrayBuffer with zero byteOffset for native addons.
function toAlignedFloat32(chunk) {
  return chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
    ? chunk
    : new Float32Array(chunk);
}

// Give quiet words up to 12 dB of help on the decoder's copy only. Smooth the
// gain over each quarter second of 16 kHz audio. Reduce it immediately before a loud onset.
function liftQuietSpeech(pcm) {
  let gain = 1;
  for (let i = 0; i < pcm.length; i += 4000) {
    const end = Math.min(i + 4000, pcm.length);
    let peak = 0;
    for (let j = i; j < end; ++j) peak = Math.max(peak, Math.abs(pcm[j]));
    const next = peak < 0.005 ? 1 : Math.min(4, Math.max(1, 0.06 / peak));
    if (gain * peak > 1) gain = 1 / peak;
    const step = (next - gain) / (end - i);
    for (let j = i; j < end; ++j) pcm[j] *= (gain += step);
  }
}

// Load only the selected engine in this process. The native decoder caches its model.
async function run({ model, metalPath, language, initialPrompt, pcmBytes }) {
  const addon = metalPath && require(metalPath);
  const file = addon && path.join(model.dir, model.files.model);
  const backend = addon && path.join(path.dirname(metalPath), "lib");
  const cpu = !addon && await ensureRecognizer(model, language);
  if (addon) addon.load(model.type, file, backend);
  if (!pcmBytes) return "";

  const samples = toFloat32Samples(pcmBytes);
  if (model.type === "whisper_metal") liftQuietSpeech(samples);
  const whisper = model.type.startsWith("whisper");
  const chunks = whisper ? splitSamplesForWhisper(samples, 16000) : [samples];
  let text = "";
  for (const chunk of chunks) {
    // Leave the first words alone. If a live phrase has no speech, its empty
    // result sends the original recording back through the full-take retry.
    if (whisper && (text || initialPrompt) && !containsSpeech(chunk)) continue;
    let result;
    if (addon) {
      const prompt = (initialPrompt + " " + text).trim().slice(-240);
      result = addon.transcribe(chunk, language, prompt);
    } else {
      const stream = cpu.createStream();
      stream.acceptWaveform({ sampleRate: 16000, samples: toAlignedFloat32(chunk) });
      result = (await cpu.decodeAsync(stream)).text;
    }
    text = (text + " " + cleanTranscriptText(result)).trim();
  }
  return text;
}

// Converts an IPC-transferred byte view into a Float32Array of PCM samples without copying when aligned.
function toFloat32Samples(pcmBytes) {
  if (pcmBytes instanceof Float32Array) {
    return pcmBytes;
  }
  const view = ArrayBuffer.isView(pcmBytes)
    ? new Uint8Array(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength)
    : new Uint8Array(pcmBytes);
  if (view.byteOffset % 4 === 0 && view.byteLength % 4 === 0) {
    return new Float32Array(view.buffer, view.byteOffset, view.byteLength / 4);
  }
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return new Float32Array(copy.buffer);
}

// Works in both Electron utilityProcess (process.parentPort) and Node child_process.fork.
const parentPort = process.parentPort || null;

function reply(payload) {
  if (parentPort) {
    parentPort.postMessage(payload);
  } else if (typeof process.send === "function") {
    process.send(payload);
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") {
    return;
  }

  try {
    const text = await run(msg);
    reply({ id: msg.id, ok: true, text });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || "Local transcription failed.");
    reply({ id: msg.id, ok: false, error: message });
  }
}

if (parentPort) {
  parentPort.on("message", (event) => {
    void handleMessage(event && "data" in event ? event.data : event);
  });
} else {
  process.on("message", (msg) => {
    void handleMessage(msg);
  });
}
