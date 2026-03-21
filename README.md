# Sohmna Sound Foundry v2 — Desktop App

Professional drum & percussion synthesizer.  
Pure synthesis — no samples. Exports 24-bit stereo WAV. Runs as a native desktop app.

---

## Setup (one time)

Make sure you have **Node.js 18+** installed. Then:

```bash
cd sohmna-app
npm install
```

---

## Development Mode

Run the app with hot-reload (changes update live):

```bash
npm run electron:dev
```

This starts Vite + Electron together. The app window opens automatically.

---

## Build Installer

Build a distributable installer for your platform:

```bash
# macOS → .dmg
npm run electron:build:mac

# Windows → .exe installer
npm run electron:build:win

# Linux → .AppImage
npm run electron:build:linux
```

The installer lands in the `release/` folder.

**Note:** You can only build macOS installers on a Mac, and Windows installers on Windows (or using CI like GitHub Actions).

---

## Project Structure

```
sohmna-app/
├── index.html              ← app shell
├── package.json            ← scripts + electron-builder config
├── vite.config.js          ← Vite setup
├── electron/
│   ├── main.cjs            ← Electron main process (window, menus, native save dialogs)
│   └── preload.cjs         ← bridge to expose native APIs safely
├── src/
│   ├── main.jsx            ← React entry point
│   └── SoundFoundry.jsx    ← entire synth engine + UI
└── build/                  ← put app icons here (icon.icns, icon.ico, icon.png)
```

---

## App Icons

Before building, add your icons to a `build/` folder:

- `build/icon.icns` — macOS (1024x1024)
- `build/icon.ico` — Windows (256x256)
- `build/icon.png` — Linux (512x512)

electron-builder will use these automatically. Without them, you'll get a default Electron icon.
