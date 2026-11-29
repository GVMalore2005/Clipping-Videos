const { app, BrowserWindow, shell, dialog, session, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');

const DEFAULT_APP_URL = process.env.CUTLINE_URL || '__CUTLINE_APP_URL__';

function createWindow() {
  const win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 960,
    minHeight: 680,
    title: 'Cutline Studio',
    backgroundColor: '#FAFAFA',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Allow Google OAuth popups to open cleanly inside desktop window
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://accounts.google.com') || url.includes('firebaseapp.com')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 660,
          autoHideMenuBar: true,
        },
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  const targetUrl =
    DEFAULT_APP_URL && DEFAULT_APP_URL !== '__CUTLINE_APP_URL__'
      ? DEFAULT_APP_URL
      : 'http://localhost:3000';

  win.loadURL(targetUrl).catch(() => {
    dialog.showErrorBox(
      'Cutline Connection',
      `Could not reach ${targetUrl}. Start the local Cutline server or set CUTLINE_URL.`
    );
  });
}

app.whenReady().then(() => {
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ['window', 'screen'] })
      .then((sources) => {
        const cutlineSource =
          sources.find((s) => s.name.includes('Cutline')) || sources[0];
        callback({ video: cutlineSource, audio: 'loopback' });
      })
      .catch(() => callback({}));
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
