const { app, BrowserWindow, ipcMain, dialog, Menu } = require("electron");
const path = require("path");
const fs = require("fs");

let mainWindow;

const isDev = !app.isPackaged;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 820,
    minWidth: 780,
    minHeight: 700,
    backgroundColor: "#08070e",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
  });

  // Smooth show after load
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  if (isDev) {
    mainWindow.loadURL("http://localhost:5173");
  } else {
    mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }

  // Custom menu
  const template = [
    {
      label: "Sohmna",
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        ...(isDev ? [{ role: "toggleDevTools" }] : []),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { role: "close" },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// ── IPC: Native "Save As" dialog for WAV export ──
ipcMain.handle("save-wav", async (event, { filename, arrayBuffer }) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: "Export WAV",
    defaultPath: filename,
    filters: [{ name: "WAV Audio", extensions: ["wav"] }],
  });

  if (canceled || !filePath) return { success: false };

  try {
    const buffer = Buffer.from(arrayBuffer);
    fs.writeFileSync(filePath, buffer);
    return { success: true, path: filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── IPC: Native folder picker for kit export ──
ipcMain.handle("save-kit", async (event, { files }) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: "Choose folder for kit export",
    properties: ["openDirectory", "createDirectory"],
  });

  if (canceled || !filePaths.length) return { success: false };

  const dir = filePaths[0];
  const saved = [];

  try {
    for (const file of files) {
      const fullPath = path.join(dir, file.filename);
      fs.writeFileSync(fullPath, Buffer.from(file.arrayBuffer));
      saved.push(fullPath);
    }
    return { success: true, dir, saved };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
