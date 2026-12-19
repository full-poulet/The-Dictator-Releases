const fs = require("node:fs/promises");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { pathToFileURL } = require("node:url");
const { app, clipboard, ClipboardItem, dialog, shell } = require("electron");

// Both recording types follow the system folder until the user chooses another one.
function defaultFolder() {
  return path.join(app.getPath("videos"), "The Dictator");
}

// Each kind has a separate destination and defaults to pasting a plain, absolute path.
function recordingSettings(raw) {
  const read = value => ({
    folder: typeof value?.folder === "string" && path.isAbsolute(value.folder) ? value.folder : "",
    copyFile: value?.copyFile === true
  });
  const audio = { ...read(raw?.audio), format: raw?.audio?.format === "mp3" ? "mp3" : "wav" };
  return { audio, video: read(raw?.video) };
}

// Only the native dialog can supply a path. Cancel a save without overwriting other settings.
async function recordingChange(window, loadConfig, update) {
  const kind = update?.kind;
  if (kind !== "audio" && kind !== "video") return {};
  const { recordings } = await loadConfig();
  const next = { ...recordings[kind] };
  if (update.choose) {
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: kind === "audio" ? "Save audio recordings to" : "Save screen recordings to",
      buttonLabel: "Choose folder", defaultPath: next.folder || app.getPath("videos"),
      properties: ["openDirectory", "createDirectory"]
    });
    if (canceled || !filePaths.length) return null;
    next.folder = path.relative(defaultFolder(), filePaths[0]) ? filePaths[0] : "";
  } else if (update.reset) next.folder = "";
  else if (typeof update.copyFile === "boolean") next.copyFile = update.copyFile;
  else if (kind === "audio" && (update.format === "wav" || update.format === "mp3")) next.format = update.format;
  return { [kind]: next };
}

// Only create the app's own folder. Never recreate a missing external drive.
async function recordingsFolder(selected = "") {
  if (selected) return selected;
  const folder = defaultFolder();
  await fs.mkdir(folder, { recursive: true, mode: 0o700 }).catch(() => {
    throw new Error("Cannot create the recordings folder. Check access to your videos folder.");
  });
  return folder;
}

// Chromium streams WebM without a duration. Reserve eight bytes in the header
// so players can show the length and seek without reloading the entire video on stop.
function reserveDuration(chunk) {
  // Only modify the streaming Segment + Info header with millisecond timestamps.
  const header = Buffer.from("1853806701ffffffffffffff1549a966", "hex");
  const scale = Buffer.from("2ad7b1830f4240", "hex");
  const start = chunk.subarray(0, 128).indexOf(header);
  const size = start + header.length;
  const info = size + 1;
  const length = chunk[size] - 0x80;
  const duration = Buffer.alloc(11);
  duration.set([0x44, 0x89, 0x88]); // Duration element, 8-byte float
  if (start < 0 || length < scale.length || length + duration.length >= 127 ||
      !chunk.subarray(info, info + scale.length).equals(scale) ||
      chunk.subarray(info, info + length).includes(duration.subarray(0, 2))) return null;
  const bytes = Buffer.concat([chunk.subarray(0, info), duration, chunk.subarray(info)]);
  bytes[size] += duration.length;
  return { bytes, offset: info + 3 };
}

/** Write and finalize in the same folder. Only completed files reach the clipboard.
 * @param {"Audio" | "Video"} kind
 * @param {{folder: string, copyFile: boolean, format?: string}} settings
 * @param {"webm" | "mp4" | "native"} [videoFormat]
 */
async function openRecording(kind, settings, videoFormat = "webm") {
  const folder = await recordingsFolder(settings.folder);
  const copyPath = !settings.copyFile;
  const date = new Date();
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  const stamp = local.toISOString().slice(0, -1).replace("T", " ").replaceAll(":", ".");
  const native = kind === "Video" && videoFormat === "native";
  const extension = kind === "Video" ? (native || videoFormat === "mp4" ? "mp4" : "webm")
    : settings.format === "mp3" ? "mp3" : "wav";
  const file = path.join(folder, `${kind} ${stamp}.${extension}`);
  // AVAssetWriter requires a new path. A private directory reserves it without unlinking a file.
  let partial = file + ".part";
  let handle;
  let directory;
  try {
    if (native) {
      directory = await fs.mkdtemp(path.join(folder, ".dictator-"));
      partial = path.join(directory, "recording.mp4.part");
    } else {
      handle = await fs.open(partial, "wx", 0o600);
    }
  } catch {
    if (kind === "Video" && settings.folder) {
      throw new Error("Cannot save to the selected video folder. Check access or cancel and choose another folder in Recordings.");
    }
    throw new Error("Cannot create a recording. Check free space and folder permissions.");
  }
  const started = performance.now();
  let durationOffset;
  let prefix;
  let written = 0;

  // Discard only the partial file created by this recording.
  async function discard() {
    await handle?.close();
    await fs.rm(partial, { force: true });
    if (directory) await fs.rmdir(directory);
  }

  return {
    discard,
    partial,
    async append(bytes) {
      if (!handle) throw new Error("This recording does not accept video chunks.");
      if (extension === "webm" && !written) {
        // Under load the first MediaRecorder chunk can be as small as one byte.
        if (prefix) bytes = Buffer.concat([prefix, bytes]);
        if (bytes.length < 128) {
          prefix = bytes;
          return;
        }
        prefix = null;
        const header = reserveDuration(bytes);
        if (header) {
          bytes = header.bytes;
          durationOffset = header.offset;
        }
      }
      await handle.writeFile(bytes);
      written += bytes.byteLength;
    },
    async finish(durationMs = performance.now() - started) {
      if (native) {
        await fs.chmod(partial, 0o600);
        written = (await fs.stat(partial)).size;
      }
      if (!written) throw new Error("The recording was empty. Please try again.");
      if (durationOffset) {
        const duration = Buffer.alloc(8);
        duration.writeDoubleBE(durationMs);
        await handle.write(duration, 0, 8, durationOffset);
      }
      await handle?.close();
      await fs.rename(partial, file);
      if (directory) await fs.rmdir(directory).catch(() => {});
      return { file, copyPath };
    }
  };
}

/** Transfer the IPC copy of a voice note to a short-lived encoder.
 * @param {Float32Array<ArrayBuffer>} samples
 * @param {"wav" | "mp3"} format
 * @returns {Promise<Uint8Array>}
 */
function encodeAudio(samples, format) {
  if (!(samples instanceof Float32Array) || !samples.length) throw new Error("No audio was recorded.");
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "encodeAudio.js"), {
      workerData: { samples, format, appPath: app.getAppPath() }, transferList: [samples.buffer]
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Audio encoding was interrupted.")));
  });
}

// Audio is already recorded when we learn that a drive is missing. Rescue the take locally.
async function saveAudio(samples, settings) {
  const bytes = await encodeAudio(samples, settings.format);
  async function write(folder) {
    const output = await openRecording("Audio", { ...settings, folder });
    try {
      await output.append(bytes);
      return await output.finish();
    } catch (error) {
      await output.discard();
      throw error;
    }
  }
  if (!settings.folder) return write("");
  try {
    return await write(settings.folder);
  } catch {
    return { ...await write(""), fallback: defaultFolder() };
  }
}

// Open only a directory, even if a previously chosen folder was replaced with a file.
async function openFolder(selected = "") {
  const folder = await recordingsFolder(selected);
  if (!(await fs.stat(folder)).isDirectory()) throw new Error("The selected folder is unavailable.");
  const error = await shell.openPath(folder);
  if (error) throw new Error(error);
}

// Explicit copies, including a second copy of identical words, supersede a pending restore.
let clipboardRevision = 0;
function copyText(text) {
  clipboardRevision++;
  return clipboard.writeText(text);
}

// Reuse the finished file for every format. A busy clipboard never invalidates a save.
async function copyRecording(file, copyPath) {
  if (copyPath) return copyText(file);
  clipboardRevision++;
  await clipboard.write([new ClipboardItem({ "text/uri-list": pathToFileURL(file).href })]);
}

// A later copy (including a recording) must win over a delayed text-paste restoration.
async function temporaryText(text) {
  let previous;
  try {
    const [item] = await clipboard.read();
    const files = item?.types.includes("text/uri-list") ? await item.getType("text/uri-list") : null;
    previous = files ? new ClipboardItem({ "text/uri-list": await files.text() }) : await clipboard.readText();
  } catch {
    // Another app may temporarily hold the clipboard. Still try the paste.
  }
  const revision = ++clipboardRevision;
  await clipboard.writeText(text);
  return async () => {
    if (previous === undefined || await clipboard.readText() !== text || revision !== clipboardRevision) return;
    if (typeof previous === "string") await clipboard.writeText(previous);
    else await clipboard.write([previous]);
  };
}

module.exports = { defaultFolder, recordingSettings, recordingChange, openRecording, saveAudio, encodeAudio, openFolder, copyRecording, copyText, temporaryText };
