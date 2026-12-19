const { createHash, verify } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

// Only the public half of our Windows release key travels with the app.
const releaseKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAklTclGz3vO34gZpF7XppuASDXAGiAbt8kLWC+08AxfU=
-----END PUBLIC KEY-----`;

// Use one stable format for signing and verification, independent of YAML key order.
function releaseInfo(version, sha512, releaseNotes) {
  const path = "The-Dictator-Setup-" + version + "-x64.exe";
  return { version, files: [{ url: path, sha512 }], path, sha512, releaseNotes };
}

// GitHub adds a tag and a display title. Never accept extra installer options from the feed.
function authenticRelease({ tag, releaseName, signature, ...info }, key = releaseKey) {
  const { version, sha512, releaseNotes } = info;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) || tag !== "v" + version ||
      typeof sha512 !== "string" || typeof releaseNotes !== "string" || typeof signature !== "string") return false;
  const expected = releaseInfo(version, sha512, releaseNotes);
  return isDeepStrictEqual(info, expected) &&
    verify(null, Buffer.from(JSON.stringify(expected)), key, Buffer.from(signature, "base64"));
}

// Stream the installer so verification doesn't load the whole file into memory.
async function installerHash(file) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("base64");
}

module.exports = { releaseInfo, authenticRelease, installerHash };
