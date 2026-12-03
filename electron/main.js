const { app, BrowserWindow, ipcMain, dialog } = require('electron')
const path = require('path')
const fs = require('fs')

const DEV_URL = 'http://localhost:5173'
// Packaged builds load dist/; unpackaged runs use the Vite dev server unless NODE_ENV=production
const isDev = !app.isPackaged && process.env.NODE_ENV !== 'production'

let mainWindow

/*
 * File access from the renderer is limited to files the user picked in a dialog:
 * open-file-dialog grants read, save-file-dialog grants write. A compromised page
 * cannot read or overwrite arbitrary files. (The MCP server reads files on its own,
 * outside the renderer.)
 */
const grantedRead = new Set()
const grantedWrite = new Set()
const key = (p) => path.resolve(String(p)).toLowerCase()

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 900,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    title: 'CNC Trainer',
  })

  // No pop-ups, no navigation away from the app
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowed = isDev ? url.startsWith(DEV_URL) : url.startsWith('file:')
    if (!allowed) event.preventDefault()
  })

  // Optional non-default MCP bridge port (e.g. a second instance for testing)
  const bridgePort = process.env.CNC_BRIDGE_PORT
  if (isDev) {
    mainWindow.loadURL(DEV_URL + (bridgePort ? `/?bridgePort=${encodeURIComponent(bridgePort)}` : ''))
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'), bridgePort ? { query: { bridgePort } } : undefined)
  }
}

/**
 * VMIDs are often ISO-8859-1 (declared in the header); otherwise UTF-8. Fallback when the
 * bytes are not UTF-8: latin1 for VMIDs, Windows-1251 for G-code (Russian comments).
 */
function decodeText(buf, fallback = 'latin1') {
  const head = buf.subarray(0, 200).toString('latin1')
  if (/encoding\s*=\s*"(ISO-8859-1|latin1)"/i.test(head)) return buf.toString('latin1')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '')
  } catch {
    try { return new TextDecoder(fallback).decode(buf) } catch { return buf.toString('latin1') }
  }
}

/*
 * Recent files, kept in userData/recent-files.json: the last VMID (loaded on start) and the
 * G-code history. A path gets in only after the user picked it in the Open dialog and the
 * renderer loaded it (remember-file); read-recent reads only paths on that list.
 */
const MAX_RECENT_PROGRAMS = 30
const recentPath = () => path.join(app.getPath('userData'), 'recent-files.json')
function loadRecent() {
  try {
    const r = JSON.parse(fs.readFileSync(recentPath(), 'utf-8'))
    return {
      lastVmid: typeof r.lastVmid === 'string' ? r.lastVmid : null,
      programs: Array.isArray(r.programs)
        ? r.programs.filter(p => p && typeof p.path === 'string').map(p => ({ path: p.path, openedAt: Number(p.openedAt) || 0 }))
        : [],
    }
  } catch {
    return { lastVmid: null, programs: [] }
  }
}
function saveRecent(r) {
  try {
    fs.mkdirSync(path.dirname(recentPath()), { recursive: true })
    fs.writeFileSync(recentPath(), JSON.stringify(r, null, 2), 'utf-8')
  } catch (err) {
    console.error('[recent] save failed:', err.message)
  }
}
function fileInfo(p) {
  try {
    const st = fs.statSync(p)
    return { exists: st.isFile(), size: st.size, mtime: st.mtimeMs }
  } catch {
    return { exists: false, size: 0, mtime: 0 }
  }
}

// IPC: Open file dialog (grants read access to the chosen file)
ipcMain.handle('open-file-dialog', async (_event, options) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    filters: options?.filters || [
      { name: 'VMID Files', extensions: ['vmid'] },
      { name: 'G-Code Files', extensions: ['mpf', 'spf', 'nc', 'tap', 'gcode'] },
      { name: 'All Files', extensions: ['*'] },
    ],
    properties: ['openFile'],
  })
  if (result.canceled || !result.filePaths[0]) return null
  grantedRead.add(key(result.filePaths[0]))
  return result.filePaths[0]
})

// IPC: Read a file previously chosen in the open dialog
ipcMain.handle('read-file', async (_event, filePath) => {
  if (!grantedRead.has(key(filePath))) return { error: 'Access denied: choose the file in the Open dialog' }
  try {
    return decodeText(fs.readFileSync(filePath), /\.vmid$/i.test(filePath) ? 'latin1' : 'windows-1251')
  } catch (err) {
    return { error: err.message }
  }
})

// IPC: Remember a file the renderer loaded successfully (only files picked in the Open dialog)
ipcMain.handle('remember-file', async (_event, kind, filePath) => {
  if (!grantedRead.has(key(filePath))) return { error: 'Access denied: choose the file in the Open dialog' }
  const r = loadRecent()
  const full = path.resolve(String(filePath))
  if (kind === 'vmid') r.lastVmid = full
  else if (kind === 'gcode') {
    r.programs = [{ path: full, openedAt: Date.now() }, ...r.programs.filter(p => key(p.path) !== key(full))].slice(0, MAX_RECENT_PROGRAMS)
  } else return { error: `Unknown kind ${kind}` }
  saveRecent(r)
  return { success: true }
})

// IPC: Recent files with their state on disk
ipcMain.handle('get-recent', async () => {
  const r = loadRecent()
  return {
    lastVmid: r.lastVmid ? { path: r.lastVmid, ...fileInfo(r.lastVmid) } : null,
    programs: r.programs.map(p => ({ ...p, ...fileInfo(p.path) })),
  }
})

// IPC: Read a file from the recent list (last VMID or G-code history)
ipcMain.handle('read-recent', async (_event, filePath) => {
  const r = loadRecent()
  const k = key(filePath)
  const isVmid = r.lastVmid !== null && key(r.lastVmid) === k
  if (!isVmid && !r.programs.some(p => key(p.path) === k)) return { error: 'Access denied: not in the recent files' }
  try {
    const text = decodeText(fs.readFileSync(filePath), isVmid ? 'latin1' : 'windows-1251')
    grantedRead.add(k)
    return text
  } catch (err) {
    return { error: err.message }
  }
})

// IPC: Drop entries from the G-code history (one path, or all when no path); the last VMID with kind 'vmid'
ipcMain.handle('forget-recent', async (_event, kind, filePath) => {
  const r = loadRecent()
  if (kind === 'vmid') r.lastVmid = null
  else r.programs = filePath ? r.programs.filter(p => key(p.path) !== key(filePath)) : []
  saveRecent(r)
  return { success: true }
})

// IPC: Save file dialog (grants write access to the chosen path)
ipcMain.handle('save-file-dialog', async (_event, options) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    filters: options?.filters || [
      { name: 'VMID Files', extensions: ['vmid'] },
      { name: 'All Files', extensions: ['*'] },
    ],
    defaultPath: options?.defaultPath || 'machine.vmid',
  })
  if (result.canceled || !result.filePath) return null
  grantedWrite.add(key(result.filePath))
  return result.filePath
})

// IPC: Write a file previously chosen in the save dialog
ipcMain.handle('save-file', async (_event, filePath, content) => {
  if (!grantedWrite.has(key(filePath))) return { error: 'Access denied: choose the file in the Save dialog' }
  try {
    fs.writeFileSync(filePath, String(content), 'utf-8')
    return { success: true }
  } catch (err) {
    return { error: err.message }
  }
})

// IPC: Capture the app window as JPEG (used by the MCP capture_screenshot tool)
ipcMain.handle('capture-page', async (_event, options) => {
  try {
    if (!mainWindow) return { error: 'No window' }
    let image = await mainWindow.webContents.capturePage()
    const maxWidth = Math.max(200, Math.min(4000, Number(options?.width) || 1200))
    if (image.getSize().width > maxWidth) image = image.resize({ width: maxWidth, quality: 'good' })
    const { width, height } = image.getSize()
    return { data: image.toJPEG(80).toString('base64'), width, height }
  } catch (err) {
    return { error: err.message }
  }
})

app.whenReady().then(createWindow)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})
