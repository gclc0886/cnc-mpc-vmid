/**
 * Opening files from disk and the recent-files lists: the last VMID (loaded on start) and the
 * G-code history. In Electron the main process keeps the lists (userData/recent-files.json) and
 * reads the files; in the browser they live in localStorage together with the file text.
 */

export type FileKind = 'vmid' | 'gcode'

export interface OpenedFile {
  name: string
  /** Absolute path (Electron); null in the browser. */
  path: string | null
  text: string
}

export interface RecentProgram {
  /** Path in Electron, local id in the browser. */
  ref: string
  name: string
  dir: string
  openedAt: number
  exists: boolean
  size: number
  /** Modification time (ms), 0 if unknown. */
  mtime: number
}

const FILTERS: Record<FileKind, { name: string; extensions: string[] }[]> = {
  vmid: [{ name: 'VMID Files', extensions: ['vmid'] }],
  gcode: [
    { name: 'G-Code Files', extensions: ['mpf', 'spf', 'nc', 'tap', 'gcode', 'cnc', 'ptp', 'h', 'iso', 'txt'] },
    { name: 'All Files', extensions: ['*'] },
  ],
}

const ACCEPT: Record<FileKind, string> = {
  vmid: '.vmid',
  gcode: '.mpf,.spf,.nc,.tap,.gcode,.cnc,.ptp,.h,.iso,.txt',
}

function split(p: string): { name: string; dir: string } {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'))
  return i < 0 ? { name: p, dir: '' } : { name: p.slice(i + 1), dir: p.slice(0, i) }
}

function unwrap(r: string | { error: string }): string {
  if (typeof r !== 'string') throw new Error(r.error)
  return r
}

// ─── Browser storage ─────────────────────────────────────────────────────────

const LS_VMID = 'cnc-trainer.lastVmid'
const LS_PROGRAMS = 'cnc-trainer.recentPrograms'
const LS_MAX_PROGRAMS = 10
/** Larger texts are not kept in localStorage (≈5 MB per origin). */
const LS_MAX_TEXT = 1_000_000

interface StoredProgram { ref: string; name: string; openedAt: number; text: string }

function lsPrograms(): StoredProgram[] {
  try {
    const v = JSON.parse(localStorage.getItem(LS_PROGRAMS) ?? '[]')
    return Array.isArray(v) ? v.filter(p => p && typeof p.text === 'string') : []
  } catch {
    return []
  }
}

function lsSet(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch (err) {
    console.warn('[recent] localStorage is full:', err)
  }
}

function browserPick(kind: FileKind): Promise<OpenedFile | null> {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = ACCEPT[kind]
  return new Promise(resolve => {
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) { resolve(null); return }
      const reader = new FileReader()
      reader.onload = () => resolve({ name: file.name, path: null, text: String(reader.result) })
      reader.onerror = () => resolve(null)
      reader.readAsText(file)
    }
    input.click()
  })
}

// ─── API ─────────────────────────────────────────────────────────────────────

/** Open dialog → file text. null if cancelled. */
export async function pickFile(kind: FileKind): Promise<OpenedFile | null> {
  const api = window.electronAPI
  if (!api) return browserPick(kind)
  const path = await api.openFileDialog({ filters: FILTERS[kind] })
  if (!path) return null
  return { name: split(path).name, path, text: unwrap(await api.readFile(path)) }
}

/** Call after the file loaded successfully: VMID becomes the start-up machine, G-code goes on top of the history. */
export async function rememberFile(kind: FileKind, file: OpenedFile): Promise<void> {
  const api = window.electronAPI
  if (api?.rememberFile) {
    if (!file.path) return
    const r = await api.rememberFile(kind, file.path)
    if (r.error) console.warn('[recent]', r.error)
    return
  }
  if (file.text.length > LS_MAX_TEXT) return
  if (kind === 'vmid') {
    lsSet(LS_VMID, { name: file.name, text: file.text })
  } else {
    const rest = lsPrograms().filter(p => p.name !== file.name)
    const entry: StoredProgram = { ref: `local:${Date.now()}`, name: file.name, openedAt: Date.now(), text: file.text }
    lsSet(LS_PROGRAMS, [entry, ...rest].slice(0, LS_MAX_PROGRAMS))
  }
}

/** The last VMID loaded from a file, or null if there is none. Throws if it can't be read. */
export async function readLastVmid(): Promise<OpenedFile | null> {
  const api = window.electronAPI
  if (api?.getRecent && api.readRecent) {
    const { lastVmid } = await api.getRecent()
    if (!lastVmid) return null
    if (!lastVmid.exists) throw new Error(`file not found: ${lastVmid.path}`)
    return { name: split(lastVmid.path).name, path: lastVmid.path, text: unwrap(await api.readRecent(lastVmid.path)) }
  }
  if (api) return null
  try {
    const v = JSON.parse(localStorage.getItem(LS_VMID) ?? 'null')
    return v && typeof v.text === 'string' ? { name: String(v.name), path: null, text: v.text } : null
  } catch {
    return null
  }
}

/** Forget the start-up VMID (e.g. after it failed to load). */
export async function forgetLastVmid(): Promise<void> {
  const api = window.electronAPI
  if (api?.forgetRecent) await api.forgetRecent('vmid')
  else if (!api) localStorage.removeItem(LS_VMID)
}

/** G-code history, most recent first. */
export async function listRecentPrograms(): Promise<RecentProgram[]> {
  const api = window.electronAPI
  if (api?.getRecent) {
    const { programs } = await api.getRecent()
    return programs.map(p => ({ ref: p.path, ...split(p.path), openedAt: p.openedAt, exists: p.exists, size: p.size, mtime: p.mtime }))
  }
  if (api) return []
  return lsPrograms().map(p => ({ ref: p.ref, name: p.name, dir: '', openedAt: p.openedAt, exists: true, size: p.text.length, mtime: 0 }))
}

/** Read a program from the history. Throws if it is gone or unreadable. */
export async function readRecentProgram(ref: string): Promise<OpenedFile> {
  const api = window.electronAPI
  if (api?.readRecent) return { name: split(ref).name, path: ref, text: unwrap(await api.readRecent(ref)) }
  const p = lsPrograms().find(x => x.ref === ref)
  if (!p) throw new Error('not in the history')
  return { name: p.name, path: null, text: p.text }
}

/** Remove one program from the history, or all of them when ref is omitted. */
export async function forgetRecentProgram(ref?: string): Promise<void> {
  const api = window.electronAPI
  if (api?.forgetRecent) { await api.forgetRecent('gcode', ref); return }
  if (api) return
  lsSet(LS_PROGRAMS, ref ? lsPrograms().filter(p => p.ref !== ref) : [])
}
