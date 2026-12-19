// Check the current desktop app and all the recording code shared by the two builds.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

for (const folder of [process.cwd(), path.join(__dirname, "..", "recording"), path.join(__dirname, "..", "ui")]) {
  for (const name of fs.readdirSync(folder)) {
    if (name.endsWith(".js")) execFileSync(process.execPath, ["--check", path.join(folder, name)], { stdio: "inherit" });
  }
}
