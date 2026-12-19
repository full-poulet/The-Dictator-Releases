const workletUrl = new URL("pcmWorklet.js", document.currentScript.src).href;

// Capture the exact mono samples the local models need. Chromium handles anti-aliasing and
// channel mixing. The silent sink keeps the audio clock independent of the output device.
async function capturePcm(input, decode, onLevel, onFailure) {
  // On busy Windows PCs, let Chromium buffer a full 100 ms worklet block between wakeups.
  const latencyHint = navigator.userAgentData?.platform === "Windows" ? 0.1 : "interactive";
  const context = new AudioContext({ sampleRate: 16000, sinkId: { type: "none" }, latencyHint });
  try {
    await context.audioWorklet.addModule(workletUrl);
    const source = context.createMediaStreamSource(input);
    const node = new AudioWorkletNode(context, "dictation-input", {
      channelCount: 1, channelCountMode: "explicit", numberOfOutputs: 0
    });
    const frames = [];
    const audio = () => joinSamples(frames);
    const live = decode ? createLiveTranscript(decode) : null;
    const flushed = Promise.withResolvers();
    node.port.onmessage = ({ data }) => {
      if (!data) return flushed.resolve();
      frames.push(data);
      live?.push(frames);
      if (onLevel) onLevel(data);
    };
    node.onprocessorerror = () => onFailure("Microphone processing stopped.");
    source.connect(node);
    await context.resume();
    const tracks = input.getAudioTracks();
    const micTime = () => tracks[0]?.stats?.deliveredFramesDuration;
    let initialMicTime = micTime() ?? 0;
    let startedAt = performance.now();
    let elapsed = 0;
    let delivered = 0;

    // Count only the live stretches on both clocks. A break must neither look like
    // missing audio nor make up for frames lost before the user pressed Pause.
    function endSegment() {
      if (startedAt === null) return;
      elapsed += performance.now() - startedAt;
      delivered += (micTime() ?? Infinity) - initialMicTime;
      startedAt = null;
    }

    return {
      live,
      setPaused(paused) {
        if (paused) endSegment();
        else {
          initialMicTime = micTime() ?? 0;
          startedAt = performance.now();
        }
        node.port.postMessage(paused ? "pause" : "resume");
        for (const track of tracks) track.enabled = !paused;
      },
      // A stalled worklet can still leave usable audio in the blocks already received.
      get bufferedAudio() { return frames.length ? audio : null; },
      async stop(asFile) {
        // Stop taking input immediately, even if the worklet never acknowledges the flush.
        endSegment();
        source.disconnect();
        for (const track of tracks) track.stop();
        node.port.postMessage("flush");
        await withTimeout(flushed.promise, 3000, "Could not finish microphone capture.");
        // The worklet can fill gaps with silence. Check the microphone clock too when available.
        const captured = frames.reduce((total, frame) => total + frame.length, 0) * 1000 / context.sampleRate;
        // Allow four 100 ms blocks for buffering and 0.1% clock drift on long takes.
        if (elapsed - Math.min(delivered, captured) > Math.max(400, elapsed * 0.001)) {
          throw new Error("Part of the recording is missing.");
        }
        if (asFile) return audio();
        return {
          tooShort: frames.length < 2,
          audio,
          transcribe: () => live.finish(frames)
        };
      },
      close() {
        node.onprocessorerror = null;
        node.port.close();
        source.disconnect();
        void context.close();
      }
    };
  } catch (error) {
    void context.close();
    throw error;
  }
}

// Decodes a recorded MediaRecorder audio blob to mono 16 kHz Float32 PCM using Web Audio.
async function decodeBlobToMono16kFloat32(blob) {
  const rawBuffer = await blob.arrayBuffer();
  const decodeCtx = new AudioContext({ sinkId: { type: "none" } });
  try {
    const audioBuffer = await decodeCtx.decodeAudioData(rawBuffer);
    const targetRate = 16000;
    const frameCount = Math.max(1, Math.ceil(audioBuffer.duration * targetRate));
    const offline = new OfflineAudioContext(1, frameCount, targetRate);
    const source = offline.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0).slice();
  } finally {
    await decodeCtx.close().catch(() => {});
  }
}

// Keep the original compressed upload for cloud dictation. Also works without AudioWorklet.
function captureWebm(input, decode, onLevel, onFailure) {
  const mimeType = pickBestMimeType();
  const recorder = new MediaRecorder(input, mimeType ? { mimeType } : {});
  const chunks = [];
  const ended = Promise.withResolvers();
  recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data); };
  recorder.onstop = () => {
    ended.resolve();
    if (isRecording) stopRecording();
  };
  recorder.onerror = event => onFailure(event.error?.message || "Recorder failed.");
  recorder.start();

  let context;
  let timer;
  if (onLevel) {
    try {
      context = new AudioContext({ sinkId: { type: "none" } });
      const meter = context.createAnalyser();
      context.createMediaStreamSource(input).connect(meter);
      meter.fftSize = 512;
      const data = new Float32Array(meter.fftSize);
      timer = setInterval(() => {
        if (recorder.state !== "recording") return;
        meter.getFloatTimeDomainData(data);
        onLevel(data);
      }, 100);
    } catch {
      // A missing meter must not interrupt the MediaRecorder fallback.
    }
  }

  return {
    setPaused(paused) {
      if (paused) recorder.pause();
      else recorder.resume();
    },
    async stop(asFile) {
      if (recorder.state !== "inactive") recorder.stop();
      await ended.promise;
      const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
      if (asFile) return blob;
      return {
        tooShort: blob.size < 300,
        audio: () => decodeBlobToMono16kFloat32(blob),
        async transcribe() {
          if (decode) return decode(await decodeBlobToMono16kFloat32(blob), "");
          return window.dictatorAPI.transcribeAudio({ provider: "openai", audioBuffer: await blob.arrayBuffer(), mimeType: blob.type });
        }
      };
    },
    close() {
      recorder.onstop = recorder.onerror = null;
      if (recorder.state !== "inactive") recorder.stop();
      clearInterval(timer);
      void context?.close();
    }
  };
}
