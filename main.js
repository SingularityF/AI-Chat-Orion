import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'path';
import Store from 'electron-store';
import { fileURLToPath } from 'url';

// Recreate __dirname for ES Modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const store = new Store();

function createWindow() {
    const win = new BrowserWindow({
        width: 800,
        height: 650,
        webPreferences: {
            // As you requested, enabling Node.js integration in the renderer
            nodeIntegration: true,
            // Disabling context isolation is necessary for nodeIntegration to work
            contextIsolation: false,
        },
    });

    // We only need to load the main index.html now
    win.loadFile('index.html');
}

app.whenReady().then(() => {
    // IPC handler to get a value from the store
    ipcMain.handle('config:get', (event, key) => {
        return store.get(key);
    });

    // IPC handler to set a value in the store
    ipcMain.handle('config:set', (event, { key, value }) => {
        store.set(key, value);
    });
    
    // The 'navigate' handler is no longer needed

    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

