const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { fork: childProcessFork } = require("child_process");

const { DEFAULT_LOCAL_MODEL_ID, LOCAL_LANGUAGE_OPTIONS, LOCAL_MODELS } = require("./localModels");
const { macBinary } = require("./nativeMac");
const WORKER_IDLE_UNLOAD_MS = 10 * 60 * 1000;

// Only Apple Silicon builds with the bundled decoder offer the Metal models.
const metalPath = process.arch === "arm64" ? macBinary("dictator_stt") : null;

// Returns only the catalog models supported on the current platform and build.
function getAvailableLocalModels() {
  return LOCAL_MODELS.filter((item) => !item.requiresMetalStt || metalPath);
}

// Returns the catalog definition for a local model ID, or null if unknown.
function getLocalModelSpec(modelId) {
  if (typeof modelId !== "string") {
    return null;
  }
  const normalized = modelId.trim();
  return LOCAL_MODELS.find((item) => item.id === normalized) || null;
}

// Normalizes a local model ID to a valid catalog entry supported on this host, falling back to default.
function normalizeLocalModelId(modelId) {
  const spec = getLocalModelSpec(modelId);
  if (spec && (!spec.requiresMetalStt || metalPath)) {
    return spec.id;
  }
  return DEFAULT_LOCAL_MODEL_ID;
}

// Normalizes a language hint code to one of the supported values ("" = auto-detect).
function normalizeLocalLanguage(language) {
  if (typeof language !== "string") {
    return "";
  }
  const normalized = language.trim().toLowerCase();
  return LOCAL_LANGUAGE_OPTIONS.some((item) => item.value === normalized) ? normalized : "";
}

// Both the utility worker and the CPU runtime need real files outside the application archive.
function unpacked(file) {
  return file.replace(/([\\/])app\.asar(?=[\\/]|$)/, "$1app.asar.unpacked");
}

// Supply the CPU runtime from the owning app, including the Windows extraResources layout.
function buildWorkerEnv(appDir) {
  const env = { ...process.env };
  const platform = os.platform() === "win32" ? "win" : os.platform();
  const modules = path.join(unpacked(appDir), "node_modules");
  const nativeDir = path.join(modules, `sherpa-onnx-${platform}-${os.arch()}`);
  // A plain object loses the case-insensitive lookup of process.env on Windows.
  const key = platform === "darwin" ? "DYLD_LIBRARY_PATH"
    : platform === "win" ? Object.keys(env).find(name => name.toLowerCase() === "path") || "PATH"
    : "LD_LIBRARY_PATH";
  env[key] = [nativeDir, env[key]].filter(Boolean).join(path.delimiter);
  env.DICTATOR_MODULES = modules;
  return env;
}

// Returns total bytes stored on disk inside a model directory (0 if absent or empty).
async function getDirSizeBytes(dirPath) {
  try {
    const entries = await fsp.readdir(dirPath, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      try {
        const stat = await fsp.stat(path.join(dirPath, entry.name));
        total += stat.size;
      } catch {
        // Ignore files removed concurrently.
      }
    }
    return total;
  } catch {
    return 0;
  }
}

// Checks whether every required file for a local model is present with its expected catalog size.
async function isModelInstalled(modelsBaseDir, spec) {
  const modelDir = path.join(modelsBaseDir, spec.id);
  try {
    for (const file of spec.files) {
      const stat = await fsp.stat(path.join(modelDir, file.name));
      if (!stat.isFile() || stat.size !== file.sizeBytes) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

// Manages local model downloads, disk status, and a persistent background transcription worker.
class LocalTranscriber {
  constructor({ modelsBaseDir, appDir = path.dirname(__dirname), utilityProcess = null, onLog = null }) {
    if (!modelsBaseDir || typeof modelsBaseDir !== "string") {
      throw new Error("LocalTranscriber requires a modelsBaseDir path.");
    }
    this.modelsBaseDir = modelsBaseDir;
    this.appDir = appDir;
    this.utilityProcess = utilityProcess;
    this.onLog = typeof onLog === "function" ? onLog : null;

    this.activeDownloads = new Map();
    this.downloadProgress = new Map();

    this.worker = null;
    this.workerLoadedModelKey = "";
    this.workerIdleTimer = null;
    this.nextRequestId = 1;
    this.pendingRequests = new Map();
    this.transcribeQueue = Promise.resolve();
  }

  // Resets the idle timer that frees loaded model memory after prolonged inactivity.
  bumpWorkerIdleTimer() {
    if (this.workerIdleTimer) {
      clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = null;
    }
    if (!this.worker) {
      return;
    }
    this.workerIdleTimer = setTimeout(() => {
      this.workerIdleTimer = null;
      if (this.pendingRequests.size === 0) {
        this.shutdownWorker();
      }
    }, WORKER_IDLE_UNLOAD_MS);
    if (typeof this.workerIdleTimer.unref === "function") {
      this.workerIdleTimer.unref();
    }
  }

  log(level, message, payload) {
    if (this.onLog) {
      this.onLog(level, message, payload);
    }
  }

  // Returns catalog entries supported on this machine, annotated with install & download state.
  async listModels() {
    const results = [];
    for (const spec of getAvailableLocalModels()) {
      const modelDir = path.join(this.modelsBaseDir, spec.id);
      const installed = await isModelInstalled(this.modelsBaseDir, spec);
      const bytesOnDisk = await getDirSizeBytes(modelDir);
      const active = this.activeDownloads.has(spec.id);
      const progress = this.downloadProgress.get(spec.id) || null;
      results.push({
        id: spec.id,
        name: spec.name,
        shortLabel: spec.shortLabel,
        description: spec.description,
        type: spec.type,
        supportsLanguageHint: spec.supportsLanguageHint,
        sizeBytes: spec.sizeBytes,
        bytesOnDisk,
        installed,
        downloading: active,
        progress: active && progress ? progress : null
      });
    }
    return results;
  }

  // Downloads all model files from Hugging Face with streaming progress and atomic file swaps.
  async downloadModel(modelId, onProgress) {
    const spec = getLocalModelSpec(modelId);
    if (!spec) {
      throw new Error(`Unknown local model "${modelId}".`);
    }
    if (spec.requiresMetalStt && !metalPath) {
      throw new Error(`${spec.name} requires the macOS Apple GPU speech addon.`);
    }

    if (this.activeDownloads.has(spec.id)) {
      throw new Error(`${spec.name} is already downloading.`);
    }

    const modelDir = path.join(this.modelsBaseDir, spec.id);
    await fsp.mkdir(modelDir, { recursive: true });

    const controller = new AbortController();
    this.activeDownloads.set(spec.id, controller);

    const totalExpectedBytes = spec.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    let completedBeforeCurrentFile = 0;
    let lastEmitAt = 0;

    const emit = (payload, force = false) => {
      const now = Date.now();
      if (!force && now - lastEmitAt < 120) {
        return;
      }
      lastEmitAt = now;
      this.downloadProgress.set(spec.id, payload);
      if (typeof onProgress === "function") {
        try {
          onProgress(payload);
        } catch {
          // Never let UI callback failures interrupt downloads.
        }
      }
    };

    emit(
      {
        modelId: spec.id,
        status: "downloading",
        downloadedBytes: 0,
        totalBytes: totalExpectedBytes,
        percent: 0,
        currentFile: spec.files[0].name
      },
      true
    );

    try {
      for (const file of spec.files) {
        if (controller.signal.aborted) {
          throw createAbortError();
        }

        const finalPath = path.join(modelDir, file.name);
        const partPath = `${finalPath}.part`;

        // Reuse already-downloaded files of matching size so interrupted downloads can resume cleanly.
        let alreadyHaveFile = false;
        try {
          const existing = await fsp.stat(finalPath);
          if (existing.isFile() && existing.size === file.sizeBytes) {
            alreadyHaveFile = true;
          }
        } catch {
          alreadyHaveFile = false;
        }

        if (alreadyHaveFile) {
          completedBeforeCurrentFile += file.sizeBytes;
          const percent = Math.min(99, Math.round((completedBeforeCurrentFile / totalExpectedBytes) * 100));
          emit(
            {
              modelId: spec.id,
              status: "downloading",
              downloadedBytes: completedBeforeCurrentFile,
              totalBytes: totalExpectedBytes,
              percent,
              currentFile: file.name
            },
            true
          );
          continue;
        }

        await fsp.rm(partPath, { force: true }).catch(() => {});

        const response = await fetch(file.url, {
          redirect: "follow",
          signal: controller.signal
        });
        if (!response.ok || !response.body) {
          throw new Error(`Failed to download ${file.name} (HTTP ${response.status}).`);
        }

        const headerLen = Number(response.headers.get("content-length") || 0);
        let fileWrittenBytes = 0;

        const writeStream = fs.createWriteStream(partPath);
        const nodeReadable = Readable.fromWeb(response.body);

        nodeReadable.on("data", (chunk) => {
          fileWrittenBytes += chunk.length;
          const totalDownloaded = completedBeforeCurrentFile + fileWrittenBytes;
          const percent = Math.min(99, Math.round((totalDownloaded / totalExpectedBytes) * 100));
          emit({
            modelId: spec.id,
            status: "downloading",
            downloadedBytes: totalDownloaded,
            totalBytes: totalExpectedBytes,
            percent,
            currentFile: file.name
          });
        });

        try {
          await pipeline(nodeReadable, writeStream);
        } catch (pipeError) {
          await fsp.rm(partPath, { force: true }).catch(() => {});
          throw pipeError;
        }

        if (headerLen > 0 && fileWrittenBytes !== headerLen) {
          await fsp.rm(partPath, { force: true }).catch(() => {});
          throw new Error(`Incomplete download for ${file.name} (${fileWrittenBytes}/${headerLen} bytes).`);
        }
        if (fileWrittenBytes !== file.sizeBytes) {
          await fsp.rm(partPath, { force: true }).catch(() => {});
          throw new Error(`Unexpected file size for ${file.name} (${fileWrittenBytes}/${file.sizeBytes} bytes).`);
        }

        await fsp.rename(partPath, finalPath);
        completedBeforeCurrentFile += file.sizeBytes;
      }

      emit(
        {
          modelId: spec.id,
          status: "done",
          downloadedBytes: totalExpectedBytes,
          totalBytes: totalExpectedBytes,
          percent: 100,
          currentFile: ""
        },
        true
      );
      this.log("info", "local-model-downloaded", { modelId: spec.id });
      return { installed: true, modelId: spec.id };
    } catch (error) {
      const cancelled = controller.signal.aborted || (error && error.name === "AbortError");
      const message = cancelled
        ? "Download cancelled."
        : error instanceof Error
          ? error.message
          : String(error || "Model download failed.");

      emit(
        {
          modelId: spec.id,
          status: cancelled ? "cancelled" : "error",
          downloadedBytes: completedBeforeCurrentFile,
          totalBytes: totalExpectedBytes,
          percent: Math.min(99, Math.round((completedBeforeCurrentFile / totalExpectedBytes) * 100)),
          currentFile: "",
          error: message
        },
        true
      );

      if (cancelled) {
        this.log("info", "local-model-download-cancelled", { modelId: spec.id });
        return { installed: false, cancelled: true, modelId: spec.id };
      }

      this.log("error", "local-model-download-failed", { modelId: spec.id, error: message });
      throw new Error(message);
    } finally {
      this.activeDownloads.delete(spec.id);
      this.downloadProgress.delete(spec.id);
    }
  }

  // Cancels an in-flight download for the given model ID.
  cancelDownload(modelId) {
    const controller = this.activeDownloads.get(modelId);
    if (!controller) {
      return false;
    }
    controller.abort();
    return true;
  }

  // Removes a downloaded model from disk, shutting down the worker first if it had that model loaded.
  async deleteModel(modelId) {
    const spec = getLocalModelSpec(modelId);
    if (!spec) {
      throw new Error(`Unknown local model "${modelId}".`);
    }
    if (this.activeDownloads.has(spec.id)) {
      this.cancelDownload(spec.id);
    }
    if (this.workerLoadedModelKey.startsWith(`${spec.id}:`)) {
      this.shutdownWorker();
    }
    const modelDir = path.join(this.modelsBaseDir, spec.id);
    await fsp.rm(modelDir, { recursive: true, force: true });
    this.log("info", "local-model-deleted", { modelId: spec.id });
    return { deleted: true, modelId: spec.id };
  }

  // Spawns the background transcription worker if not already running.
  ensureWorker() {
    if (this.worker) {
      return this.worker;
    }

    const workerPath = unpacked(path.join(__dirname, "localTranscriberWorker.js"));
    const env = buildWorkerEnv(this.appDir);

    // Desktop builds use Electron. Standalone audio checks run the same worker in Node.
    const proc = this.utilityProcess
      ? this.utilityProcess.fork(workerPath, [], { env, serviceName: "The Dictator Local Transcription" })
      : childProcessFork(workerPath, [], { env, serialization: "advanced" });

    this.worker = proc;
    this.workerLoadedModelKey = "";

    const handleWorkerMessage = (msg) => {
      if (!msg || typeof msg !== "object") {
        return;
      }
      const pending = this.pendingRequests.get(msg.id);
      if (!pending || pending.proc !== proc) {
        return;
      }
      this.pendingRequests.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg);
      } else {
        pending.reject(new Error(msg.error || "Local transcription failed."));
      }
    };

    const handleWorkerExit = (code) => {
      if (this.worker === proc) {
        this.worker = null;
        this.workerLoadedModelKey = "";
      }
      const reason = new Error(`Local transcription worker exited unexpectedly (code ${code}).`);
      for (const [reqId, pending] of this.pendingRequests) {
        if (pending.proc === proc) {
          this.pendingRequests.delete(reqId);
          pending.reject(reason);
        }
      }
    };

    proc.on("message", handleWorkerMessage);
    proc.on("exit", handleWorkerExit);
    if (!this.utilityProcess) {
      proc.on("error", (err) => {
        this.log("error", "local-worker-error", err);
      });
    }

    return proc;
  }

  // Sends one request to the worker and awaits its correlated response.
  sendWorkerRequest(payload, timeoutMs = 120000) {
    const proc = this.ensureWorker();
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          this.shutdownWorker();
          reject(new Error("Local transcription timed out. Please try again."));
        }
      }, timeoutMs);

      this.pendingRequests.set(id, {
        proc,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });

      const message = { ...payload, id };
      if (this.utilityProcess) {
        proc.postMessage(message);
      } else {
        proc.send(message);
      }
    });
  }

  // Loading shares the transcription queue so the first phrase cannot start a second load.
  warmup(options) {
    return this.runModel(options);
  }

  // Forward mono 16 kHz samples without a second encode or decode.
  async transcribePcm(pcmBuffer, sampleRate, options) {
    const pcmBytes = ArrayBuffer.isView(pcmBuffer)
      ? new Uint8Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength)
      : new Uint8Array(pcmBuffer);
    if (!pcmBytes.length || pcmBytes.length % 4 || sampleRate !== 16000) {
      throw new Error("Expected 16 kHz PCM audio.");
    }
    const text = await this.runModel(options, pcmBytes);
    if (!text) throw new Error("Transcription returned no text.");
    return text;
  }

  // Use one decoder at a time, including during model changes. Restart its idle clock on failure too.
  runModel({ modelId, language, initialPrompt } = {}, pcmBytes = null) {
    const spec = getLocalModelSpec(normalizeLocalModelId(modelId));
    const hint = spec.supportsLanguageHint ? normalizeLocalLanguage(language) : "";
    const key = spec.id + ":" + hint;
    const run = this.transcribeQueue.then(async () => {
      if (!pcmBytes && this.worker && this.workerLoadedModelKey === key) {
        this.bumpWorkerIdleTimer();
        return true;
      }
      if (!await isModelInstalled(this.modelsBaseDir, spec)) {
        if (!pcmBytes) return false;
        throw new Error(`Local model "${spec.name}" is not downloaded yet. Open Speech to download it.`);
      }
      if (this.workerLoadedModelKey && !this.workerLoadedModelKey.startsWith(spec.id + ":")) {
        this.shutdownWorker();
      }
      try {
        const response = await this.sendWorkerRequest({
          type: pcmBytes ? "transcribe" : "warmup",
          model: { id: spec.id, type: spec.type, dir: path.join(this.modelsBaseDir, spec.id), files: spec.modelFiles },
          metalPath: spec.requiresMetalStt ? metalPath : null,
          language: hint,
          initialPrompt: typeof initialPrompt === "string" ? initialPrompt.slice(-240) : "",
          pcmBytes
        });
        this.workerLoadedModelKey = key;
        return pcmBytes ? response.text?.trim() : true;
      } catch (error) {
        this.shutdownWorker();
        throw error;
      } finally {
        this.bumpWorkerIdleTimer();
      }
    });
    this.transcribeQueue = run.catch(() => {});
    return run;
  }

  // Stops the background transcription worker cleanly and frees loaded model memory.
  shutdownWorker() {
    if (this.workerIdleTimer) {
      clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = null;
    }
    const proc = this.worker;
    this.worker = null;
    this.workerLoadedModelKey = "";
    if (!proc) {
      return;
    }
    try {
      proc.kill();
    } catch {
      // Ignore kill errors if the worker already exited.
    }
  }

  // Defers worker shutdown until any queued local transcription finishes.
  shutdownWhenIdle() {
    this.transcribeQueue = this.transcribeQueue.then(() => {
      if (this.pendingRequests.size === 0) {
        this.shutdownWorker();
      }
    });
  }

  // Cancels any running downloads and shuts down the worker on app exit.
  dispose() {
    for (const [, controller] of this.activeDownloads) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on shutdown.
      }
    }
    this.activeDownloads.clear();
    this.shutdownWorker();
  }
}

function createAbortError() {
  const err = new Error("Download cancelled.");
  err.name = "AbortError";
  return err;
}

module.exports = {
  DEFAULT_LOCAL_MODEL_ID,
  LOCAL_LANGUAGE_OPTIONS,
  LOCAL_MODELS,
  LocalTranscriber,
  getAvailableLocalModels,
  getLocalModelSpec,
  normalizeLocalLanguage,
  normalizeLocalModelId
};
