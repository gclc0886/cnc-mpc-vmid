/// <reference types="vite/client" />

interface ElectronAPI {
  readFile: (filePath: string) => Promise<string | { error: string }>
  openFileDialog: (options?: object) => Promise<string | null>
  saveFile: (filePath: string, content: string) => Promise<{ success?: boolean; error?: string }>
  saveFileDialog: (options?: object) => Promise<string | null>
  capturePage?: (options?: { width?: number }) =>
    Promise<{ data: string; width: number; height: number } | { error: string }>
  rememberFile?: (kind: 'vmid' | 'gcode', filePath: string) => Promise<{ success?: boolean; error?: string }>
  getRecent?: () => Promise<{
    lastVmid: RecentFileInfo | null
    programs: (RecentFileInfo & { openedAt: number })[]
  }>
  readRecent?: (filePath: string) => Promise<string | { error: string }>
  forgetRecent?: (kind: 'vmid' | 'gcode', filePath?: string) => Promise<{ success?: boolean }>
}

interface RecentFileInfo { path: string; exists: boolean; size: number; mtime: number }

interface Window {
  electronAPI?: ElectronAPI
}
