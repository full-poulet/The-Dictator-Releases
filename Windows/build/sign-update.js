const { createPrivateKey, sign } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { version } = require("../package.json");
const { releaseInfo, authenticRelease, installerHash } = require("../release");

// Run on the trusted signing machine after testing. Read a base64 PKCS#8 key from stdin.
async function signUpdate(directory) {
  const notes = readFileSync(join(__dirname, "release-notes.md"), "utf8").trim();
  const file = join(directory, "The-Dictator-Setup-" + version + "-x64.exe");
  const info = releaseInfo(version, await installerHash(file), notes);
  const key = createPrivateKey({ key: Buffer.from(readFileSync(0, "utf8").trim(), "base64"), format: "der", type: "pkcs8" });
  const signature = sign(null, Buffer.from(JSON.stringify(info)), key).toString("base64");
  const signed = { ...info, signature };
  if (!authenticRelease({ tag: "v" + version, ...signed })) throw new Error("Wrong Windows release key or version.");
  // JSON is valid YAML, including multiline notes and version strings.
  writeFileSync(join(directory, "latest.yml"), JSON.stringify(signed, null, 2) + "\n");
}

signUpdate(process.argv[2] || join(__dirname, "../dist")).catch(() => {
  console.error("Could not sign the Windows update. Check the installer, version, notes and signing key.");
  process.exitCode = 1;
});
