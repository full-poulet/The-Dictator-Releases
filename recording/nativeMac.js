const fs = require("node:fs");
const path = require("node:path");

let native;

// Electron loads native code from the real directory beside the application archive.
function macBinary(name) {
  if (process.platform !== "darwin") return null;
  const app = path.dirname(__dirname).replace(/\/app\.asar$/, "/app.asar.unpacked");
  const file = path.join(app, "native", "macos", "build", name + ".node");
  return fs.existsSync(file) ? file : null;
}

// Development builds can still use the Electron capture and paste paths.
function loadMacNative() {
  if (native !== undefined) return native;
  const filename = macBinary("dictator_native");
  try {
    native = filename ? require(filename) : null;
  } catch (error) {
    console.warn("Using Electron screen capture.", error.message);
    native = null;
  }
  return native;
}

module.exports = { loadMacNative, macBinary };
