const { parentPort, workerData } = require("node:worker_threads");

// Encode off the UI thread, in one-second blocks so the encoder never needs the entire take at once.
async function encodeMp3({ samples, appPath }) {
  // On Windows this worker lives beside app.asar, while the dependency lives inside it.
  const { createMp3Encoder } = require(require.resolve("wasm-media-encoders", { paths: [appPath] }));
  const encoder = await createMp3Encoder();
  const sampleRate = 16000;
  encoder.configure({ channels: 1, sampleRate, outputSampleRate: sampleRate, bitrate: 48 });
  const blocks = [];
  for (let i = 0; i < samples.length; i += sampleRate) {
    // The encoder reuses its output buffer on the next call.
    blocks.push(Buffer.from(encoder.encode([samples.subarray(i, i + sampleRate)])));
  }
  blocks.push(encoder.finalize());
  return Buffer.concat(blocks);
}

// Write mono, signed 16-bit PCM using the same 16 kHz samples as local speech recognition.
function encodeWav(samples) {
  const size = samples.length * 2;
  const wav = Buffer.alloc(44 + size);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + size, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(size, 40);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.min(1, Math.max(-1, samples[i]));
    wav.writeInt16LE(Math.round(sample * (sample < 0 ? 32768 : 32767)), 44 + 2 * i);
  }
  return wav;
}

// Only load the MP3 codec for compressed notes. WAV keeps the original 16-bit PCM representation.
async function encode() {
  const bytes = workerData.format === "mp3" ? await encodeMp3(workerData) : encodeWav(workerData.samples);
  parentPort.postMessage(bytes, workerData.format === "mp3" ? [] : [bytes.buffer]);
}

void encode();
