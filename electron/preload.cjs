const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sohmnaElectron", {
  // Save a single WAV file with native dialog
  saveWAV: (filename, arrayBuffer) =>
    ipcRenderer.invoke("save-wav", { filename, arrayBuffer }),

  // Save entire kit to a folder
  saveKit: (files) =>
    ipcRenderer.invoke("save-kit", { files }),

  // Check if running in Electron
  isElectron: true,

  // Platform info
  platform: process.platform,
});
