// Join mono 16 kHz frames only when a decoder or an audio file needs a contiguous buffer.
function joinSamples(frames) {
  const samples = new Float32Array(frames.reduce((sum, frame) => sum + frame.length, 0));
  let offset = 0;
  for (const frame of frames) {
    samples.set(frame, offset);
    offset += frame.length;
  }
  return samples;
}

// Queue complete phrases while the microphone is still live. Keep the original frames for
// saving as a file or retrying the whole take if a partial result fails.
function createLiveTranscript(decode) {
  const sampleRate = 16000;
  let start = 0;
  let pause = 0;
  let speech = 0;
  let silence = 0;
  let peak = 0;
  let previousRms = 0;
  let rises = 0;
  let stopped = false;
  let transcript = Promise.resolve("");

  // Decode in order, so Whisper has a little context from the previous phrase.
  function enqueue(frames) {
    transcript = transcript.then(async text => {
      if (stopped) return "";
      const result = await decode(joinSamples(frames), text.slice(-240));
      if (!result?.text?.trim()) throw new Error("Empty phrase");
      return (text + " " + result.text.trim()).trim();
    }).catch(() => {
      stopped = true;
      return "";
    });
  }

  return {
    // The worklet sends 100 ms blocks. Measure each half separately to spot quiet words.
    push(frames) {
      if (stopped) return;
      const frame = frames.at(-1);
      for (let i = 0; i < frame.length; i += 800) {
        const end = Math.min(i + 800, frame.length);
        let energy = 0, variation = 0;
        for (let j = i; j < end; j++) {
          energy += frame[j] * frame[j];
          if (j > i) variation += (frame[j] - frame[j - 1]) ** 2;
        }
        const rms = Math.sqrt(energy / (end - i));
        peak = Math.max(peak, rms);
        if (rms >= Math.min(0.014, Math.max(0.001, peak * 0.06))) {
          // Listen for repeated rises in voiced sound. A hum is steady, and keyboard
          // clicks and breath vary much faster between adjacent samples than vowels.
          if (rms > 2 * previousRms && variation < energy / 3) rises++;
          // After a pause, count sustained sound, excluding the attacks and rapid
          // decays of isolated thumps. Any unconfirmed ending stays in the take.
          if (!pause || (rms > previousRms / 2 && rms < previousRms * 2)) speech += end - i;
          silence = 0;
        } else {
          silence += end - i;
        }
        previousRms = rms;
      }
      if (rises < 5) return;
      // Hold a possible break until there is a new phrase. This keeps short endings,
      // breathing and keyboard sounds with the last words, which are decoded only once.
      if (pause && speech >= 2 * sampleRate) {
        enqueue(frames.slice(start, pause));
        start = pause;
        pause = 0;
      }
      if (speech >= 5 * sampleRate && silence >= 10400) { // 650 ms pause
        pause = frames.length;
        peak /= 3; // Allow a softer phrase after the pause without resetting to room noise.
        speech = silence = rises = 0;
      }
    },
    cancel() { stopped = true; },
    async finish(frames) {
      if (start && !stopped) {
        enqueue(frames.slice(start));
        const text = await transcript;
        if (!stopped) return { text };
      }
      return decode(joinSamples(frames), "");
    }
  };
}

if (typeof module === "object") module.exports = { createLiveTranscript, joinSamples };
