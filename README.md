# The Dictator

Dictate into the app you're using, save a voice note or record your screen on Windows and macOS. With an on-device speech model, you can transcribe offline. Email, Ask AI and cloud transcription use OpenAI.

- **Windows** · [Setup, keyboard shortcuts and updates](Windows/README.md) · [GitHub Releases](https://github.com/full-poulet/The-Dictator-Releases/releases)
- **macOS** · [Build the app](#build-macos-app-bundle) · [First run](#first-run)

The Dictator's original code is available under the [MIT license](LICENSE). See the [third-party notices](licenses/README.txt) for bundled components and their source.

## Using Studio on macOS

**Studio** lets you dictate, save a voice note or record your screen. Closing the window leaves the app running in the menu bar. Choose **Open Studio** there to return.

- **Dictation** starts with **Command+Shift+D**. Press it again to paste your chosen result into the app where you started. Dictating in Studio copies the result instead. If the original app is unavailable, text opens in a floating window and files or paths stay on the clipboard.
- **Email** drafts a message with a greeting and sign-off. **Ask AI** uses your spoken instructions to transform the rest of the take. Both send the transcript to OpenAI, even with local speech recognition.
- **Transcripts** keeps your last five original dictations on this device. Select a row to expand it, search for a phrase or copy the full text. Clearing history leaves recordings in their folders.

## First run

1. In **Speech**, select **On device**, choose a model and click **Download model**. For Apple Silicon, **Whisper Large v3 Turbo (Apple GPU)** supports German and Swiss German language hints. **Parakeet v3 (Apple GPU)** is faster and detects the language automatically. Each GPU model has its own download. CPU models remain available.
2. Choose your microphone at the top of Studio. **Preferences → Check access** tests it without saving any audio.
3. To use Email, Ask AI or cloud transcription, save an OpenAI API key in **AI writing**. You can also set your email sign-off there. With **OpenAI** selected under **Speech**, the app sends audio to OpenAI when you request a transcript.
4. To change a shortcut, select its field in **Shortcuts** and press the new keys. Delete or the × button clears it. Email defaults to **Command+Shift+E** and Ask AI to **Command+Shift+G**.
5. Enable **Open at login** in **Preferences** to start quietly in the menu bar.

## Requirements
- macOS 13 or later
- Node.js 22.12 or later for development
- Optional: OpenAI API key (only needed for Email and Ask AI modes, or OpenAI cloud dictation)

## Setup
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

Use **Pause** in the small voice panel or the video preview. **Resume** continues the same recording and leaves out the break. You can also pause and resume from Studio or the menu bar. **Stop** still works while paused.

For audio only, choose **Voice note** in Studio or **Voice Note** in the menu bar. Stop to copy the file or its path, as set under **Recordings → After Stop → Voice notes**. This works without a speech model or API key.

Tap **Control** by itself or choose **Switch to voice note** during dictation to save the whole take, including speech before the switch. Voice notes stay local and offer file and path choices only.

For video, press **Command+Option+R** or click **Record screen**. The picker opens on the screen with the active window, or the one under the pointer if no window is available. Select one or more screens. **System audio** starts on. You can turn it off. The picker uses the microphone selected in Studio unless you choose a different one or **Off** for this recording.

Click **Start recording**. The small preview opens on a screen you aren’t recording when one is available. Adjust **Microphone** and **System audio** as you record. Each starts at 100% and mutes at 0%. A source turned off in the picker stays off. **Hide** or close the preview to keep recording, then choose **Show Recording Controls** from the menu bar to bring it back. While **REC** is showing, click **Stop**, press the shortcut again or choose **Stop Screen Recording** from the menu bar to save the video. Starting with the shortcut lets the app paste your chosen video file or path into the original app.

In **Settings → Recordings**, use **Choose…** to set separate folders for video and audio. Click a folder path to open it. **Reset** returns that row to `~/Movies/The Dictator`. Changing folders leaves existing files untouched.

Audio files default to **WAV** (16 kHz mono, 16-bit PCM, about 1.9 MB per minute). For smaller files, select **MP3** (48 kbps, about 360 KB per minute) beside **Audio**. This setting applies to saved dictation audio and voice notes.

If your Mac shuts down in the middle of a native recording, completed video fragments may survive. In the video folder, press **Command+Shift+.** in Finder to show hidden items. Copy the file inside the matching `.dictator-…` folder and give the copy an `.mp4` extension. Very short or static recordings may have no complete fragments.

If a video folder is unavailable, reconnect it or choose another before recording. If the audio folder becomes unavailable, the app saves the take in the default folder and tells you where to find it.

The Mac app records H.264 MP4 with ScreenCaptureKit and the hardware encoder. If native capture cannot start, the built-in Electron recorder can take over. The Electron recorder prefers MP4 when a compatible encoder is available and otherwise saves WebM.

For small text, select one screen. With hardware acceleration the limits are 3840 × 2160 at 30 fps for one screen, 1920 × 1080 each at 24 fps for two, or 1280 × 720 each at 20 fps for three or more. The software fallback uses up to 1920 × 1080 at 20 fps for one screen and smaller tiles for multiple screens.

To discard a dictation or audio take, press **Esc** then **Return**. For video, choose **Discard Screen Recording…** in the menu bar and confirm. Escape stays available to the app you’re filming.

Files stay out of transcript history. You can change or clear shortcuts in **Shortcuts**.

In **System Settings → Privacy & Security**, allow Microphone for voice, Screen & System Audio Recording for video and system audio, and Accessibility for the Control tap and auto-paste. Reopen the app after changing screen permissions. Without keyboard access, choose **Switch to Voice Note** in the menu bar while dictating.

## Build macOS app bundle
Install the Xcode command line tools and Node development headers on the build Mac. For Apple GPU dictation, also install `brew install whisper-cpp` on Apple Silicon. The build uses the Homebrew libraries in `/opt/homebrew` (tested with whisper-cpp 1.9.1 and ggml 0.18). Without the Parakeet headers, the app still builds with CPU models. Run `npm run build:native` before `npm start` to use these modules in development. The packaging commands build them automatically.

For a stable app identity when granting Accessibility permissions, run the packaged app.

```bash
npm run pack:mac
```

The packaged app is in `dist/mac-arm64/The Dictator.app`.
1. Quit dev Electron/Terminal runs.
2. Open `dist/mac-arm64/The Dictator.app` once.
3. Grant microphone access when prompted.
4. For auto-paste, grant Accessibility to `The Dictator` in macOS settings.
5. Close the window when finished; it keeps running from the menu bar icon.

Optional installer artifacts:
```bash
npm run dist:mac
```

## Notes
- API key is stored in your local Electron user data config file.
- Shortcut registration can fail if another app already uses the same key combo.
- `Whisper Large v3 Turbo` is the default local model; `gpt-4o-mini-transcribe` is the default when using OpenAI cloud dictation.
- Email and Ask AI drafting default to `gpt-5-mini`, with fallbacks if needed.
- For auto-paste on macOS, allow Accessibility control for Electron/Terminal.
- The app includes an `Open System Settings` button and a `Recheck` button under **Preferences** if access is missing.
- Main process runtime logs are written to `~/Library/Application Support/The Dictator/logs/main.log`.
- Native macOS crash reports are available in `~/Library/Logs/DiagnosticReports/`.
- Optional crash workaround: start with `THE_DICTATOR_SAFE_V8=1 npm start` to run V8 in `--jitless` mode.

To regenerate the app and tray icons, run `python3 scripts/generate_icon.py` from the repository root with Pillow installed.
