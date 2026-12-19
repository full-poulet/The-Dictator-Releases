// Compile against the stable Node API, then copy the speech engines and their dependencies
// into the app. End users need neither a compiler nor Homebrew.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

if (process.platform !== "darwin") {
  console.log("Native Mac modules require a Mac build host.");
  process.exit(0);
}

const root = path.resolve(__dirname, "../native/macos");
const out = path.join(root, "build");
const include = [path.resolve(path.dirname(process.execPath), "../include/node"),
  "/opt/homebrew/include/node", "/usr/local/include/node"]
  .find(dir => fs.existsSync(path.join(dir, "node_api.h")));
if (!include) throw new Error("Install the Node development headers to build native modules.");
fs.mkdirSync(out, { recursive: true });

// Build a module for the host architecture. Electron supplies the Node symbols when loading it.
function compile(name, flags) {
  const binary = path.join(out, name + ".node");
  execFileSync("/usr/bin/clang++", [
    "-std=c++17", "-O3", "-fobjc-arc", "-bundle",
    "-undefined", "dynamic_lookup", "-DNAPI_VERSION=8", "-I", include,
    ...flags, "-o", binary, path.join(root, name + ".mm")
  ], { stdio: "inherit" });
  return binary;
}

const frameworks = ["AppKit", "AVFoundation", "CoreAudio", "CoreGraphics", "CoreImage",
  "CoreMedia", "CoreVideo", "Metal", "ScreenCaptureKit", "VideoToolbox"];
compile("dictator_native", ["-mmacosx-version-min=13.0", ...frameworks.flatMap(name => ["-framework", name])]);

const lib = path.join(out, "lib");
const opt = "/opt/homebrew/opt";
const whisper = path.join(opt, "whisper-cpp");
const ggml = path.join(opt, "ggml");
const plugins = path.join(ggml, "libexec");
// Clear only the generated speech bundle, including stale plugins from previous versions.
fs.rmSync(lib, { recursive: true, force: true });
fs.rmSync(path.join(out, "dictator_stt.node"), { force: true });
if (process.arch !== "arm64" || !fs.existsSync(path.join(whisper, "include/parakeet.h"))) {
  console.log("Building with CPU dictation only. Metal needs whisper-cpp with Parakeet on Apple Silicon.");
  process.exit(0);
}

const stt = compile("dictator_stt", [
  "-I", path.join(whisper, "include"), "-I", path.join(ggml, "include"),
  "-L", path.join(whisper, "lib"), "-L", path.join(ggml, "lib"),
  "-lwhisper", "-lparakeet", "-lggml"
]);
fs.mkdirSync(lib);

// Include only the linked ggml installation. Its dynamically loaded backends are not
// listed by otool, so add those explicitly before following the library dependencies.
const files = new Map();
function bundle(source) {
  const name = path.basename(source);
  if (files.has(name)) return;
  const target = path.join(lib, name);
  fs.copyFileSync(source, target);
  fs.chmodSync(target, 0o755);
  files.set(name, target);
}
for (const name of fs.readdirSync(plugins)) {
  if (/^libggml-.*\.(so|dylib)$/.test(name)) bundle(path.join(plugins, name));
}
if (!files.has("libggml-metal.so")) throw new Error("Missing the ggml Metal backend.");

// Rewrite each non-system load command. Fail the build if any dependency cannot be bundled.
function relocate(binary) {
  const local = binary !== stt;
  const args = [];
  if (binary.endsWith(".dylib")) args.push("-id", "@loader_path/" + path.basename(binary));
  const lines = execFileSync("/usr/bin/otool", ["-L", binary], { encoding: "utf8" }).split("\n");
  for (const line of lines.slice(1)) {
    const dep = line.trim().split(" (")[0];
    if (!dep || dep.startsWith("/System/") || dep.startsWith("/usr/lib/")) continue;
    const name = path.basename(dep);
    if (name === path.basename(binary)) continue;
    if (dep.startsWith("@rpath/")) {
      const file = [ggml, whisper, path.join(opt, "libomp")].map(dir => path.join(dir, "lib", name))
        .find(candidate => fs.existsSync(candidate));
      if (!file) throw new Error("Unresolved library " + dep);
      bundle(file);
    } else {
      bundle(dep);
    }
    args.push("-change", dep, (local ? "@loader_path/" : "@loader_path/lib/") + name);
  }
  if (args.length) execFileSync("/usr/bin/install_name_tool", [...args, binary]);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", binary]);
}
relocate(stt);
for (const binary of files.values()) relocate(binary);
for (const [dir, license] of [[ggml, "LICENSE"], [whisper, "LICENSE"], [path.join(opt, "libomp"), "LICENSE.TXT"]]) {
  fs.copyFileSync(path.join(dir, license), path.join(lib, path.basename(dir) + "-LICENSE.txt"));
}
console.log("Bundled Apple GPU speech engines and", files.size, "native libraries.");
