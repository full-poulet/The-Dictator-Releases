# The Dictator

[GitHub Releases](https://github.com/full-poulet/The-Dictator-Releases/releases) · [MIT license](../LICENSE) · [Third-party notices](../licenses/README.txt)

**Studio** lets you dictate, save a voice note or record your screen. Closing the window leaves the app running in the system tray. Choose **Open Studio** there to return.

- **Dictation** starts with **Ctrl+Shift+D**. Press it again to paste your chosen result into the app where you started. Dictating in Studio copies the result instead. If the original app is unavailable, text opens in a floating window and files or paths stay on the clipboard.
- **Email** drafts a message with a greeting and sign-off. **Ask AI** uses your spoken instructions to transform the rest of the take. Both send the transcript to OpenAI, even with local speech recognition.
- **Transcripts** keeps your last five original dictations on this device. Select a row to expand it, search for a phrase or copy the full text. Clearing history leaves recordings in their folders.

## First run

1. In **Speech**, select **On device**, choose a model and click **Download model**.
2. Choose your microphone at the top of Studio. **Preferences → Check access** tests it without saving any audio.
3. To use Email, Ask AI or cloud transcription, save an OpenAI API key in **AI writing**. You can also set your email sign-off there. With **OpenAI** selected under **Speech**, the app sends audio to OpenAI when you request a transcript.
4. To change a shortcut, select its field in **Shortcuts** and press the new keys. Delete or the × button clears it. Email defaults to **Ctrl+Shift+E** and Ask AI to **Ctrl+Shift+G**.
5. Enable **Open at login** in **Preferences** to start quietly in the system tray.

## Requirements
- Windows 10/11
- Node.js 22.12 or later for development
- Optional: OpenAI API key (only needed for Email and Ask AI modes, or OpenAI cloud dictation)

## Setup
Keep the full repository together. Run these commands from the `Windows` directory. Both desktop apps use the shared `recording` and `ui` directories beside it.

```bash
npm install
npm start
```

`npm start` now auto-restarts the app on JS/HTML/CSS/JSON changes.
Use `npm run start:once` if you want a single run without file watching.

## Local dictation

For text dictation, the app loads the selected model while opening the microphone. During dictation it processes complete phrases on your computer, then delivers one transcript when you stop. If a phrase fails, it retries the original recording. Local Whisper checks later sections with the bundled [Silero speech detector](https://github.com/snakers4/silero-vad) so a long pause or a noisy ending is less likely to add words. This check runs offline and leaves voice note files untouched. The speech process exits after ten idle minutes to free memory.

## Choose what happens after Stop

In **Recordings → After Stop**, choose **Text** (the default), **Audio file** or **Full audio path** for dictation. For screen recordings choose **Video file** or **Full video path** separately. Changes during a recording apply to your next take. A full path includes the folder, name and extension. File attachments work in apps that accept them.

After Stop, the small panel shows your other choices. Move the pointer over it to keep it open. You can also use the same buttons in **Studio** until your next take, dismissal or quit. These buttons only copy, so nothing gets inserted twice. File and path always refer to the same saved recording.

Text dictation keeps the latest audio in memory and only saves a file if you ask for it. Clearing transcript history releases that dictation too. A dictation that starts with a file or path needs no speech model or API key. Choose **Text** later to transcribe it on device, or **Text via OpenAI** to send the recording to your selected cloud service.

## Voice notes and screen recording

Use **Pause** in the small voice panel or the video preview. **Resume** continues the same recording and leaves out the break. You can also pause and resume from Studio or the tray menu. **Stop** still works while paused.

For audio only, choose **Voice note** in Studio or **Voice Note** in the system tray. Stop to copy the file or its path, as set under **Recordings → After Stop → Voice notes**. This works without a speech model or API key.

Tap **Ctrl** by itself or choose **Switch to voice note** during dictation to save the whole take, including speech before the switch. Voice notes stay local and offer file and path choices only.

For video, press **Ctrl+Alt+R** or click **Record screen**. The picker opens on the screen with the active window, or the one under the pointer if no window is available. Select one or more screens. **System audio** starts on. You can turn it off. The picker uses the microphone selected in Studio unless you choose a different one or **Off** for this recording.

Click **Start recording**. The small preview opens on a screen you aren’t recording when one is available. Adjust **Microphone** and **System audio** as you record. Each starts at 100% and mutes at 0%. A source turned off in the picker stays off. **Hide** or close the preview to keep recording, then choose **Show Recording Controls** from the tray menu to bring it back. While the tray icon shows a red dot, click **Stop**, press the shortcut again or choose **Stop Screen Recording** from the tray menu to save the video. Starting with the shortcut lets the app paste your chosen video file or path into the original app.

In **Settings → Recordings**, use **Choose…** to set separate folders for video and audio. Click a folder path to open it. **Reset** returns that row to **Videos → The Dictator**. Changing folders leaves existing files untouched.

Audio files default to **WAV** (16 kHz mono, 16-bit PCM, about 1.9 MB per minute). For smaller files, select **MP3** (48 kbps, about 360 KB per minute) beside **Audio**. This setting applies to saved dictation audio and voice notes.

If a video folder is unavailable, reconnect it or choose another before recording. If the audio folder becomes unavailable, the app saves the take in the default folder and tells you where to find it.

The Electron recorder prefers MP4 when a compatible encoder is available and otherwise saves WebM.

For small text, select one screen. With hardware acceleration the limits are 3840 × 2160 at 30 fps for one screen, 1920 × 1080 each at 24 fps for two, or 1280 × 720 each at 20 fps for three or more. The software fallback uses up to 1920 × 1080 at 20 fps for one screen and smaller tiles for multiple screens.

To discard a dictation or audio take, press **Esc** then **Enter**. For video, choose **Discard Screen Recording…** in the tray menu and confirm. Escape stays available to the app you’re filming.

Files stay out of transcript history. You can change or clear shortcuts in **Shortcuts**.

## Windows updates

If you're on 0.2.10, choose **Quit The Dictator** from the tray and run the new installer once. Upgrading in place keeps your settings and history. Uninstalling removes app data.

Starting with 0.2.11, the installed x64 app checks GitHub Releases at launch and every six hours. You can also use **Preferences → Check for updates** or the tray menu. Before downloading a new version in the background, the app verifies the signature on the version, filename, SHA-512 checksum and release notes. It checks the installer again before restart. This protects in-app updates. The first installer still needs a trusted source and may show an unknown publisher warning. Click **Update available** to read what changed. Finish any recordings, save any partial audio and choose **Restart and install** when you're ready.

## Build Windows app artifacts
For Windows packaging:

```bash
npm run pack:win
```

Optional installer artifacts:
```bash
npm run dist:win
```

To prepare a GitHub release, set the version in the Windows package and write a short plain-text summary in `build/release-notes.md` (up to 600 characters). Run this on Windows from the `Windows` directory.
```bash
npm run dist:win:update
```

The build stays local. Its unsigned `latest.yml` cannot authorize an update.

1. Test the exact installer and check its hash against the build output. On a trusted machine, use the matching reviewed source and run `node build/sign-update.js <directory-containing-installer>` from `Windows`. Supply the base64 PKCS#8 Ed25519 key on standard input from a secret manager. Keep it out of GitHub, build machines, logs and command arguments.
2. The signing command checks the key against the public key in `release.js` and writes signed metadata to `latest.yml` beside the installer. This signature is separate from Windows Authenticode.
3. Create a draft tagged `v<version>` from the matching source commit. Attach the tested x64 installer, signed `latest.yml` and [corresponding library sources](../licenses/README.txt). Verify the draft assets against the signed files before publishing. Published assets are locked. Use a higher version for corrections.

If you distribute a fork, replace the public key in `Windows/release.js` and change the GitHub owner and repository in `Windows/package.json` before building. Otherwise your fork will check for updates from The Dictator's official release channel.

Clean, shareable installer (outputs a single `dist/*.exe` file):
```bash
npm run dist:win:share
```

Notes:
- Build Windows installers on Windows (or CI) for the most reliable NSIS output.
- Auto-paste on Windows is best effort (`Ctrl+V` to the previously active app window).
- If auto-paste fails, the floating transcript window opens automatically.
- If recording fails with a system permission error, use the app's `Microphone settings` button.
- `dist:win:share` removes update metadata files (`latest.yml`, `.blockmap`) and is not suitable for auto-update channels.
- Uninstall removes app data by default (`deleteAppDataOnUninstall` enabled in NSIS config).

## Notes
- API key is stored in your local app user data config file.
- Shortcut registration can fail if another app already uses the same key combo.
- `Whisper Large v3 Turbo` is the default local model; `gpt-4o-mini-transcribe` is the default when using OpenAI cloud dictation.
- Email and Ask AI drafting default to `gpt-5-mini`, with fallbacks if needed.

To regenerate the app and tray icons, run `python3 scripts/generate_icon.py` from the repository root with Pillow installed.
