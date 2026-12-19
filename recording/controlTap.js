const { Worker, parentPort, workerData } = require("node:worker_threads");

// Electron accelerators require a non-modifier key. Ignore chords, clicks, scrolling and holds.
function listenForControl({ uIOhook, UiohookKey }, onTap) {
  const held = new Set();
  let pending = null;
  let pressedAt = 0;
  let mouseDown = false;
  const reset = () => { pending = null; };
  const down = event => {
    const control = event.keycode === UiohookKey.Ctrl || event.keycode === UiohookKey.CtrlRight;
    if (!control) return reset();
    // Repeated key-down events must never restart a hold or re-arm a chord.
    if (held.has(event.keycode)) return;
    held.add(event.keycode);
    if (held.size > 1 || mouseDown || event.shiftKey || event.altKey || event.metaKey) return reset();
    pending = event.keycode;
    pressedAt = performance.now();
  };
  const up = event => {
    held.delete(event.keycode);
    const tapped = pending === event.keycode && performance.now() - pressedAt <= 600;
    reset();
    if (tapped) onTap();
  };

  const events = {
    keydown: down, keyup: up, wheel: reset,
    mousedown() { mouseDown = true; reset(); },
    mouseup() { mouseDown = false; reset(); }
  };
  uIOhook.start();
  for (const [name, callback] of Object.entries(events)) uIOhook.on(name, callback);
  return () => {
    for (const [name, callback] of Object.entries(events)) uIOhook.off(name, callback);
    uIOhook.stop();
  };
}

// The native hook can wait for the Cocoa main queue during shutdown. Start and stop it
// on one worker, leaving the queue free. Only a tap for the current take crosses threads.
function createControlListener(resolveHook, onTap, onReady) {
  let worker;
  let take = 0;
  const unavailable = error => {
    worker = null;
    console.warn("Control tap unavailable. Use the tray menu.", error.message);
    onReady(false);
  };
  return enabled => {
    take++;
    if (!enabled) return worker?.postMessage(null);
    try {
      if (!worker) {
        worker = new Worker(__filename, { workerData: resolveHook() });
        worker.on("message", ({ id, tapped }) => {
          if (id !== take) return;
          if (tapped) onTap();
          else onReady(true);
        });
        worker.once("error", unavailable);
        worker.unref();
      }
      worker.postMessage(take);
    } catch (error) {
      unavailable(error);
    }
  };
}

if (parentPort) {
  const hook = require(workerData);
  let stop;
  parentPort.on("message", id => {
    if (!id) return stop?.();
    stop = listenForControl(hook, () => parentPort.postMessage({ id, tapped: true }));
    parentPort.postMessage({ id, tapped: false });
  });
}

module.exports = { createControlListener, listenForControl };
