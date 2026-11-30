<p align="center">
  <img src="assets/icon.png" width="96" alt="FrameApp icon">
</p>

<h1 align="center">FrameApp</h1>

<p align="center">
  <b>A free, open-source screen recorder and screenshot tool for Windows.</b><br>
  No limits · No account · No watermark · No ads
</p>

<p align="center">
  <a href="https://github.com/argobaz/FrameApp/releases/latest"><b>⬇&nbsp; Download for Windows</b></a>
</p>

<p align="center">
  <img src="docs/screenshots/record.png" width="300" alt="FrameApp main window">
  &nbsp;
  <img src="docs/screenshots/editor.png" width="520" alt="FrameApp screenshot editor">
</p>

## Features

- **Record your screen** — the whole screen or an area you drag, saved as MP4 (H.264 + AAC).
- **System audio and microphone** — record either, both or neither. Switch them on or off and change their levels *while you record*.
- **Screenshots with a quick editor** — pen, rectangle, arrow, text and blur/pixelate.
- **After every capture:** Copy · Save As · Show in Folder · Delete. A copied video can be pasted straight into Discord or any folder.
- **Desktop toolbar** — a tiny bar on the edge of your screen for one-click captures. It never shows up in your recordings and never steals focus from your game.
- **Timer bar** — pause, stop, cancel and audio switches while recording. It is invisible in recordings too, or you can hide it completely.
- **Save where you want** — auto-save to a folder, or choose a location every time.
- **Hotkeys** — `Ctrl+Shift+F9` start/stop recording, `Ctrl+Shift+F10` screenshot. (The Print Screen key stays with Windows.)
- 30 or 60 FPS, three quality levels, multi-monitor support, optional 3-second countdown, dark theme.

<p align="center">
  <img src="docs/screenshots/gallery.png" width="300" alt="Gallery">
  &nbsp;
  <img src="docs/screenshots/settings.png" width="300" alt="Settings">
</p>
<p align="center">
  <img src="docs/screenshots/timerbar.png" alt="Timer bar while recording">
  &nbsp;&nbsp;
  <img src="docs/screenshots/toolbar.png" alt="Desktop toolbar">
</p>

## Download and install

1. Download **FrameApp-Setup-1.0.0.exe** from the [latest release](https://github.com/argobaz/FrameApp/releases/latest).
2. Run it. Windows may say *"Windows protected your PC"*, because the installer isn't code-signed (signing certificates cost money and this is a free hobby project). Click **More info → Run anyway**.
3. FrameApp starts right away. You'll find the small toolbar on the right edge of your screen and the FrameApp icon in the system tray.

**Requirements:** Windows 10 (version 2004 or newer) or Windows 11, 64-bit.

## How to use

| To… | Do this |
|---|---|
| Record the whole screen | Toolbar 🎥 then click anywhere, or press `Ctrl+Shift+F9` |
| Record an area | Toolbar 🎥 then drag a rectangle |
| Stop recording | Toolbar ⏹, the timer bar, `Ctrl+Shift+F9`, or a click on the red tray icon |
| Take a screenshot | Toolbar 📷 or `Ctrl+Shift+F10`, then drag an area |
| Cancel a selection | `Esc` or right-click |

Captures are saved to `Videos\FrameApp` (change it in **Settings → Save location**).
FrameApp keeps running in the system tray so the hotkeys always work. Right-click the tray icon and choose **Quit** to exit.

## Privacy

FrameApp works completely offline: no account, no telemetry, no ads, no uploads. Your recordings never leave your PC.

## Build from source

```
git clone https://github.com/argobaz/FrameApp.git
cd FrameApp
npm install
npm start          # run the app
npm run dist       # build the installer into dist/
```

Requires Node.js 20 or newer.

**Tech:** Electron 45 · Chromium's MediaRecorder with WASAPI loopback for screen and audio capture · FFmpeg for the final MP4 · plain HTML, CSS and JavaScript (no framework).

## Built with Claude

FrameApp was designed and written with [**Claude**](https://claude.ai), Anthropic's AI assistant, in Claude Code — from the first idea to this README — guided and tested by [@argobaz](https://github.com/argobaz).

## License

FrameApp is free and open source under the [MIT License](LICENSE).
The installer includes [FFmpeg](https://ffmpeg.org), which is licensed under the GPL v3 — see [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
