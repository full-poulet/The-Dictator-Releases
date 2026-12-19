const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { listenForControl } = require("../recording/controlTap");
const { createShortcuts, normalizeShortcuts } = require("../recording/shortcuts");
const { selectRecordingFormat } = require("../recording/codec");
const { createLiveTranscript } = require("../recording/vadStream");
const { createUpdates } = require("../Windows/updates");

const { generateKeyPairSync, sign } = require("node:crypto");
const { releaseInfo, installerHash } = require("../Windows/release");

// Use a fresh test key and this file as a small stand-in installer.
async function updateFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const info = releaseInfo("1.0.1", await installerHash(__filename), "Release notes");
  const signature = sign(null, Buffer.from(JSON.stringify(info)), privateKey).toString("base64");
  const updateInfo = { ...info, signature, tag: "v1.0.1" };
  const updater = Object.assign(new EventEmitter(), {
    installerPath: __filename,
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo }),
    downloadUpdate: async () => { updater.downloads++; },
    quitAndInstall: () => { updater.restarts++; },
    downloads: 0, restarts: 0
  });
  return { updater, updateInfo, updates: createUpdates(updater, () => {}, publicKey) };
}

test("only publisher-approved Windows updates can download or restart", async () => {
  const { updater, updateInfo, updates } = await updateFixture();
  const original = { ...updateInfo };
  for (const change of [
    { signature: undefined }, { releaseNotes: "Changed" }, { tag: "v1.0.2" },
    releaseInfo("1.0.1", await installerHash(require.resolve("../Windows/updates")), original.releaseNotes),
    { files: [{ ...original.files[0], isAdminRightsRequired: true }] }
  ]) {
    Object.assign(updateInfo, original, change);
    await updates.check();
    assert.equal(updates.status.state, "error");
    assert.equal(updater.downloads, 0);
  }
  Object.assign(updateInfo, original);
  await updates.check();
  assert.equal(updater.downloads, 1);
  updater.installerPath = require.resolve("../Windows/updates");
  assert.equal(await updates.install(() => false), false);
  assert.equal(updater.restarts, 0);
  assert.equal(updates.status.state, "error");
});

test("a verified update waits for a single restart even if recording starts during verification", async () => {
  const { updater, updates } = await updateFixture();
  await updates.check();
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(await updates.install(() => true), false);
  let busy = false;
  const pending = updates.install(() => busy);
  busy = true;
  assert.equal(await pending, false);
  await updates.check();
  assert.equal(updater.downloads, 1);
  assert.equal(updater.restarts, 0);
  assert.equal(await updates.install(() => false), true);
  assert.equal(await updates.install(() => false), false);
  assert.equal(updater.restarts, 1);
});

test("only a standalone left or right Control tap redirects a dictation", () => {
  const hook = Object.assign(new EventEmitter(), { start() {}, stop() {} });
  const keys = { Ctrl: 29, CtrlRight: 3613 };
  let taps = 0;
  const stop = listenForControl({ uIOhook: hook, UiohookKey: keys }, () => taps++);
  const press = keycode => hook.emit("keydown", { keycode });
  const release = keycode => hook.emit("keyup", { keycode });

  release(keys.Ctrl); // End of the start shortcut.
  press(keys.Ctrl);
  press(46); // Ctrl+C
  release(46);
  press(keys.Ctrl); // Repeated key-down before the physical release.
  release(keys.Ctrl);
  press(keys.Ctrl);
  hook.emit("mousedown");
  release(keys.Ctrl);
  press(keys.Ctrl);
  release(keys.Ctrl);
  hook.emit("mouseup");
  assert.equal(taps, 0);
  for (const key of [keys.Ctrl, keys.CtrlRight]) {
    press(key);
    release(key);
  }
  stop();
  press(keys.Ctrl);
  release(keys.Ctrl);
  assert.equal(taps, 2);
});

test("the new video default leaves existing and disabled shortcuts alone", () => {
  const shortcut = process.platform === "darwin" ? "Alt+Command+R" : "Alt+Ctrl+R";
  const settings = normalizeShortcuts({ shortcut, emailShortcut: "" });
  assert.equal(settings.shortcut, shortcut);
  assert.equal(settings.emailShortcut, "");
  assert.equal(settings.videoShortcut, "");
});

test("a conflict or a failed save keeps the previous video shortcut working", async () => {
  const bindings = new Set();
  const shortcuts = createShortcuts({
    register: key => key !== "F11" && !bindings.has(key) && Boolean(bindings.add(key)),
    unregister: key => bindings.delete(key)
  }, () => {});
  const settings = normalizeShortcuts({ shortcut: "Control+Shift+A", videoShortcut: "F8" });
  shortcuts.start(settings);
  const save = videoShortcut => shortcuts.save(settings, { videoShortcut }, async () => {
    throw new Error("Disk full");
  });
  await assert.rejects(save("Shift+Ctrl+A"), /already assigned/);
  await assert.rejects(save("F11"), /Could not register/);
  await assert.rejects(save("F9"), /Disk full/);
  assert.ok(bindings.has("F8"));
  assert.ok(!bindings.has("F9"));
  assert.equal(shortcuts.snapshot(settings).activeShortcuts.videoShortcut, "F8");
});

test("screen recorder prefers hardware H.264 MP4 and falls back to lean VP8 WebM", async () => {
  const hwFormat = await selectRecordingFormat({
    hasAudio: true,
    screenCount: 1,
    MediaRecorderApi: { isTypeSupported: (t) => t.includes("avc1.4d0033") || t.includes("vp8") },
    VideoEncoderApi: { isConfigSupported: async ({ codec }) => ({ supported: codec.startsWith("avc1.") }) }
  });
  assert.equal(hwFormat.extension, "mp4");
  assert.equal(hwFormat.profile.width, 3840);

  const swFormat = await selectRecordingFormat({
    hasAudio: true,
    screenCount: 1,
    // The muxer accepts MP4, but the encoder refuses hardware acceleration.
    MediaRecorderApi: { isTypeSupported: () => true },
    VideoEncoderApi: { isConfigSupported: async () => ({ supported: false }) }
  });
  assert.equal(swFormat.extension, "webm");
  assert.equal(swFormat.mimeType, "video/webm;codecs=vp8,opus");
  assert.equal(swFormat.profile.width, 1920);
  assert.equal(swFormat.profile.fps, 20);
});

test("a pause inside a microphone block skips the break and Stop still flushes its tail", () => {
  const frames = [];
  let input;
  // Feed the actual worklet short, distinguishable stretches without opening a microphone.
  runInNewContext(readFileSync(require.resolve("../recording/pcmWorklet"), "utf8"), {
    AudioWorkletProcessor: class { port = { postMessage: data => frames.push(data) }; },
    registerProcessor: (_, Processor) => { input = new Processor(); }
  });
  const feed = (length, value) => input.process([[new Float32Array(length).fill(value)]]);
  const command = data => input.port.onmessage({ data });
  feed(1000, 0.25);
  command("pause");
  feed(3200, 1);
  command("resume");
  feed(800, 0.5);
  command("pause");
  feed(1600, 1);
  command("flush");
  assert.deepEqual(frames.map(frame => frame?.length ?? null), [1600, 200, null]);
  assert.ok(frames[0].subarray(0, 1000).every(value => value === 0.25));
  assert.ok(frames[0].subarray(1000).every(value => value === 0.5));
  assert.ok(frames[1].every(value => value === 0.5));
});

// Use 100 ms worklet frames with changing levels for speech and a constant level for hum.
function dictate(decode) {
  const live = createLiveTranscript(decode);
  const frames = [];
  return {
    speak(blocks, value, low = value * 0.4) {
      for (let i = 0; i < blocks; i++) {
        frames.push(new Float32Array(1600).fill(i % 4 < 2 ? value : low));
        live.push(frames);
      }
    },
    finish: () => live.finish(frames)
  };
}

test("quiet speech keeps its final phrase, with context, without decoding a silent tail", async () => {
  const prompts = [];
  const take = dictate(async (_, prompt) => {
    prompts.push(prompt);
    return { text: prompt ? "Two." : "One." };
  });
  take.speak(55, 0.005);
  take.speak(7, 0);
  take.speak(53, 0.003);
  take.speak(60, 0);
  assert.deepEqual(await take.finish(), { text: "One. Two." });
  assert.deepEqual(prompts, ["", "One."]);

  // A soft word after a louder phrase must survive, without repeating that phrase.
  const lengths = [];
  const lastWord = dictate(async samples => {
    lengths.push(samples.length);
    return { text: samples[62 * 1600] ? "Bring two." : "Bring." };
  });
  lastWord.speak(55, 0.25);
  lastWord.speak(7, 0);
  lastWord.speak(4, 0.004);
  lastWord.speak(60, 0.012, 0.012); // A steady hum after the word is not another phrase.
  assert.deepEqual(await lastWord.finish(), { text: "Bring two." });
  assert.deepEqual(lengths, [126 * 1600]);
});

test("a failed final phrase retries the whole original take and never pastes a partial transcript", async () => {
  const lens = [];
  const take = dictate(async (samples, prompt) => {
    lens.push(samples.length);
    if (prompt) throw new Error("Worker stopped");
    return { text: samples.at(-1) ? "Complete." : "Partial." };
  });
  take.speak(55, 0.2);
  take.speak(7, 0);
  take.speak(30, 0.1);
  assert.deepEqual(await take.finish(), { text: "Complete." });
  assert.deepEqual(lens, [62 * 1600, 30 * 1600, 92 * 1600]);
});
