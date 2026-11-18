# Cutline Desktop App

Run **Cutline Studio** as a dedicated native desktop window on macOS, Windows, or Linux.

## Option A — Instant Browser Desktop Install (Recommended, Zero Setup)
1. Open Cutline in Chrome, Edge, or Arc.
2. Click **Install Desktop App** inside the **Desktop App** tab (or the install icon in the address bar).
3. Cutline opens as a standalone desktop window with an app icon in your Dock / Start Menu and offline shell support.

## Option B — Standalone Electron Desktop App
Requires Node.js 20+:

```bash
npm install
npm start
```

### Build Native Installer (.dmg / .exe / .AppImage)
```bash
npm run dist
```
