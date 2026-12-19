const { authenticRelease, installerHash } = require("./release");

// Keep the current result for Studio even if the check finishes before its window loads.
function createUpdates(updater, notify, publicKey) {
  let status = { state: "idle", message: "Checks automatically every six hours." };
  let expectedHash;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowDowngrade = false;
  updater.disableWebInstaller = true;
  updater.disableDifferentialDownload = true;

  // Send plain text only. Release notes are covered by the publisher signature.
  function show(state, message, notes = "") {
    status = { state, message, notes };
    notify(status);
  }

  updater.on("download-progress", ({ percent }) => {
    if (status.state === "downloading" && Number.isFinite(percent)) {
      show("downloading", "Downloading update… " + Math.round(percent) + "%", status.notes);
    }
  });
  updater.on("error", () => {
    show("error", "Couldn’t " + (status.state === "installing" ? "install" :
      status.state === "downloading" ? "download" : "check for") + " the update. Try again.");
  });

  // Don't trust the installer, checksum or release notes until the publisher approves all three.
  async function check() {
    if (status.state !== "idle" && status.state !== "error") return;
    show("checking", "Checking for updates…");
    try {
      const result = await updater.checkForUpdates();
      if (!result) return show("error", "Couldn’t check for updates. Try again.");
      if (!result.isUpdateAvailable) return show("idle", "You’re up to date.");
      const info = result.updateInfo;
      if (!authenticRelease(info, publicKey)) return show("error", "Couldn’t verify the update. Download blocked.");
      const notes = info.releaseNotes.trim().slice(0, 600);
      show("downloading", "Downloading version " + info.version + "…", notes);
      await updater.downloadUpdate();
      expectedHash = info.sha512;
      show("ready", "Version " + info.version + " is ready to install.", notes);
    } catch {
      if (status.state !== "error") show("error", "Couldn’t get the update. Try again.");
    }
  }

  // Recheck the cached file on approval. A shortcut can start a take while hashing.
  async function install(isBusy) {
    if (status.state !== "ready" || isBusy()) return false;
    const ready = status;
    show("verifying", "Verifying installer…");
    const file = updater.installerPath;
    try {
      if (await installerHash(file) !== expectedHash || file !== updater.installerPath) throw new Error();
    } catch {
      show("error", "Installation blocked. Reopen the app to download again.");
      return false;
    }
    if (isBusy()) {
      show("ready", ready.message, ready.notes);
      return false;
    }
    show("installing", "Restarting to install…");
    updater.quitAndInstall(true, true);
    return status.state === "installing";
  }

  return { check, install, get status() { return status; } };
}

module.exports = { createUpdates };
