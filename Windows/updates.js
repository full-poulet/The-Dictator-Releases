// Keep the current result for Studio even if the check finishes before its window loads.
function createUpdates(updater, notify) {
  let status = { state: "idle", message: "Checks automatically every six hours." };
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = false;
  updater.disableWebInstaller = true;
  updater.disableDifferentialDownload = true;

  // Send plain text only. The release summary comes from the build's update metadata.
  function show(state, message, notes = "") {
    status = { state, message, notes };
    notify(status);
  }

  updater.on("checking-for-update", () => show("checking", "Checking for updates…"));
  updater.on("update-not-available", () => show("idle", "You’re up to date."));
  updater.on("update-available", ({ version, releaseNotes }) => {
    const notes = typeof releaseNotes === "string" ? releaseNotes.trim().slice(0, 600) : "";
    show("downloading", "Downloading version " + version + "…", notes);
  });
  updater.on("download-progress", ({ percent }) => {
    if (status.state === "downloading" && Number.isFinite(percent)) {
      show("downloading", "Downloading update… " + Math.round(percent) + "%", status.notes);
    }
  });
  updater.on("update-downloaded", ({ version }) => {
    show("ready", "Version " + version + " is ready to install.", status.notes);
  });
  updater.on("error", () => {
    show("error", "Couldn’t " + (status.state === "installing" ? "install" :
      status.state === "downloading" ? "download" : "check for") + " the update. Try again.");
  });

  // A scheduled check must never replace an update that's already downloading or ready.
  async function check() {
    if (status.state !== "idle" && status.state !== "error") return;
    try {
      const result = await updater.checkForUpdates();
      await result?.downloadPromise;
    } catch {
      // electron-updater reports check and download failures through its error event.
    }
  }

  // Check again at the actual handoff. A shortcut may have started a take since the click.
  function install(busy) {
    if (busy || status.state !== "ready") return false;
    show("installing", "Restarting to install…");
    updater.quitAndInstall(true, true);
    return status.state === "installing";
  }

  return { check, install, get status() { return status; } };
}

module.exports = { createUpdates };
