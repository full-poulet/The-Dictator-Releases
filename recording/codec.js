// Limit the pixels captured per display before scaling or compositing them.
function captureProfile(count, hardware) {
  const profiles = hardware
    ? [[3840, 2160, 30, 6000000], [1920, 1080, 24, 5000000], [1280, 720, 20, 4500000]]
    : [[1920, 1080, 20, 3500000], [1280, 720, 18, 3000000], [800, 450, 15, 2500000]];
  const [width, height, fps, videoBitsPerSecond] = profiles[Math.min(count, 3) - 1];
  return { width, height, fps, videoBitsPerSecond };
}

// Check both the MP4 muxer and an encoder for the intended output dimensions. A positive
// WebCodecs hint is a preference, not a guarantee about the GPU MediaRecorder will use.
async function selectRecordingFormat({
  hasAudio, screenCount, MediaRecorderApi = globalThis.MediaRecorder, VideoEncoderApi = globalThis.VideoEncoder
}) {
  const profile = captureProfile(screenCount, true);
  const cols = Math.ceil(Math.sqrt(screenCount));
  const rows = Math.ceil(screenCount / cols);
  const width = Math.min(3840, cols * profile.width);
  const height = Math.min(2160, rows * profile.height);
  for (const codec of ["avc1.4d0033", "avc1.640033", "hvc1.1.6.L153.B0"]) {
    const mimeType = (hasAudio ? [",mp4a.40.2", ",opus"] : [""])
      .map(audio => 'video/mp4;codecs="' + codec + audio + '"')
      .find(type => MediaRecorderApi.isTypeSupported(type));
    if (!mimeType) continue;
    try {
      const result = await VideoEncoderApi?.isConfigSupported({
        codec, width, height, framerate: profile.fps, bitrate: profile.videoBitsPerSecond,
        hardwareAcceleration: "prefer-hardware"
      });
      if (result?.supported) return { mimeType, extension: "mp4", profile };
    } catch {
      // Another codec or the software profile may still work on this device.
    }
  }

  const vp8 = hasAudio ? "video/webm;codecs=vp8,opus" : "video/webm;codecs=vp8";
  return {
    mimeType: MediaRecorderApi.isTypeSupported(vp8) ? vp8 : "video/webm",
    extension: "webm", profile: captureProfile(screenCount, false)
  };
}

if (typeof module === "object") module.exports = { selectRecordingFormat };
