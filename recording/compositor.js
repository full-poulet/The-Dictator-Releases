// Fit selected displays into an even-pixel grid no larger than 4K.
function computeTileLayout(sizes) {
  const cols = Math.ceil(Math.sqrt(sizes.length));
  const rows = Math.ceil(sizes.length / cols);
  const cellWidth = Math.max(2, Math.min(3840 / cols, Math.max(...sizes.map(s => s.width))) & ~1);
  const cellHeight = Math.max(2, Math.min(2160 / rows, Math.max(...sizes.map(s => s.height))) & ~1);
  return { cols, rows, cellWidth, cellHeight, canvasWidth: cols * cellWidth, canvasHeight: rows * cellHeight };
}

// Keep one frame per input and release replaced frames immediately.
function readDisplay(track, changed) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let stopped = false;
  let frame;
  let failure;
  const first = Promise.withResolvers();
  (async () => {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) break;
      if (stopped) return value.close();
      frame?.close();
      frame = value;
      first.resolve();
      changed();
    }
    if (!frame) first.reject(new Error("A display disconnected."));
  })().catch(error => {
    failure = error;
    first.reject(error);
    changed();
  });
  return {
    ready: first.promise,
    get image() {
      if (failure) throw failure;
      return frame;
    },
    get width() { return frame.displayWidth; },
    get height() { return frame.displayHeight; },
    close() {
      stopped = true;
      frame?.close();
      reader.cancel().catch(() => {});
    }
  };
}

// Older renderers can still notify us when new frames arrive via a muted video element.
function playDisplay(track, changed) {
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = new MediaStream([track]);
  function update() {
    if (!video.srcObject) return;
    changed();
    video.requestVideoFrameCallback(update);
  }
  update();
  return {
    ready: video.play(), image: video,
    get width() { return video.videoWidth; },
    get height() { return video.videoHeight; },
    close() {
      video.pause();
      video.srcObject = null;
    }
  };
}

// Repaint only when a display changed or a one-second heartbeat is due. Limit both
// compositing and queued writes, even if several high-refresh displays change at once.
async function combineScreens(tracks, fps, useFrames = typeof MediaStreamTrackProcessor === "function" &&
  typeof MediaStreamTrackGenerator === "function") {
  const sources = [];
  let dirty = true;
  let timer;
  let track;
  let writer;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const source of sources) source.close();
    writer?.close().catch(() => {});
    track?.stop();
  }

  try {
    for (const input of tracks) {
      sources.push((useFrames ? readDisplay : playDisplay)(input, () => { dirty = true; }));
    }
    await Promise.race([
      Promise.all(sources.map(source => source.ready)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("A screen did not start. Please try again.")), 4000);
      })
    ]);
    clearTimeout(timer);
    if (sources.some(source => !source.width || !source.height)) throw new Error("No display image available.");
    const { cols, cellWidth, cellHeight, canvasWidth, canvasHeight } = computeTileLayout(sources);
    const canvas = useFrames ? new OffscreenCanvas(canvasWidth, canvasHeight) : document.createElement("canvas");
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    if (useFrames) {
      track = new MediaStreamTrackGenerator({ kind: "video" });
      writer = track.writable.getWriter();
    } else {
      [track] = canvas.captureStream(0).getVideoTracks();
    }
    track.contentHint = "detail";
    let last = 0;
    let writing = false;
    async function paint() {
      const now = performance.now();
      if (stopped || writing || (!dirty && now - last < 1000)) return;
      last = now;
      dirty = false;
      ctx.fillRect(0, 0, canvasWidth, canvasHeight);
      sources.forEach(({ image, width, height }, i) => {
        const scale = Math.min(cellWidth / width, cellHeight / height);
        const w = Math.round(width * scale), h = Math.round(height * scale);
        const x = (i % cols) * cellWidth + (cellWidth - w) / 2;
        const y = Math.floor(i / cols) * cellHeight + (cellHeight - h) / 2;
        ctx.drawImage(image, x, y, w, h);
      });
      if (!writer) return track.requestFrame();
      const frame = new VideoFrame(canvas, { timestamp: Math.round(now * 1000) });
      writing = true;
      try {
        await writer.write(frame);
      } finally {
        frame.close();
        writing = false;
      }
    }
    return {
      track, stop,
      // Keep just the latest inputs during a break. Don't render a full canvas until Resume.
      start(recorder, onError) {
        const draw = () => paint().catch(() => { if (!stopped) onError(); });
        const run = () => {
          if (stopped) return;
          dirty = true;
          timer = setInterval(draw, 1000 / fps);
          draw();
        };
        recorder.onpause = () => clearInterval(timer);
        recorder.onresume = run;
        run();
      }
    };
  } catch (error) {
    stop();
    if (useFrames) return combineScreens(tracks, fps, false);
    throw error;
  }
}
