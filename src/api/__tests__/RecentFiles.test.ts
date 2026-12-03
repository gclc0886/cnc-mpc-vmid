// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest'
import {
  rememberFile, readLastVmid, forgetLastVmid, listRecentPrograms, readRecentProgram, forgetRecentProgram,
} from '../RecentFiles'

/** Electron main-process side, as in electron/main.js: recent list + files on "disk". */
function fakeElectron(disk: Record<string, string>) {
  let lastVmid: string | null = null
  let programs: { path: string; openedAt: number }[] = []
  let now = 1000
  const info = (p: string) => ({ path: p, exists: p in disk, size: disk[p]?.length ?? 0, mtime: 0 })
  const api: ElectronAPI = {
    readFile: async p => disk[p] ?? { error: 'ENOENT' },
    openFileDialog: async () => null,
    saveFile: async () => ({ success: true }),
    saveFileDialog: async () => null,
    rememberFile: async (kind, p) => {
      if (kind === 'vmid') lastVmid = p
      else programs = [{ path: p, openedAt: now++ }, ...programs.filter(x => x.path !== p)]
      return { success: true }
    },
    getRecent: async () => ({
      lastVmid: lastVmid ? info(lastVmid) : null,
      programs: programs.map(p => ({ ...info(p.path), openedAt: p.openedAt })),
    }),
    readRecent: async p => (p === lastVmid || programs.some(x => x.path === p)) && p in disk ? disk[p] : { error: 'Access denied' },
    forgetRecent: async (kind, p) => {
      if (kind === 'vmid') lastVmid = null
      else programs = p ? programs.filter(x => x.path !== p) : []
      return { success: true }
    },
  }
  return api
}

describe('Recent files (Electron)', () => {
  const disk: Record<string, string> = {
    'C:\\POSTs\\m.vmid': '<VMID/>',
    'C:\\NC\\A.MPF': 'G0 X1',
    'C:\\NC\\B.MPF': 'G0 X2',
  }
  beforeEach(() => { window.electronAPI = fakeElectron(disk) })

  it('remembers the last VMID and reads it back on start', async () => {
    expect(await readLastVmid()).toBeNull()
    await rememberFile('vmid', { name: 'm.vmid', path: 'C:\\POSTs\\m.vmid', text: '<VMID/>' })
    expect(await readLastVmid()).toEqual({ name: 'm.vmid', path: 'C:\\POSTs\\m.vmid', text: '<VMID/>' })
    await forgetLastVmid()
    expect(await readLastVmid()).toBeNull()
  })

  it('a missing last VMID is an error naming the file', async () => {
    await rememberFile('vmid', { name: 'gone.vmid', path: 'C:\\POSTs\\gone.vmid', text: '' })
    await expect(readLastVmid()).rejects.toThrow('file not found: C:\\POSTs\\gone.vmid')
  })

  it('G-code history: newest first, reopening moves to the top, name and folder split', async () => {
    await rememberFile('gcode', { name: 'A.MPF', path: 'C:\\NC\\A.MPF', text: '' })
    await rememberFile('gcode', { name: 'B.MPF', path: 'C:\\NC\\B.MPF', text: '' })
    await rememberFile('gcode', { name: 'A.MPF', path: 'C:\\NC\\A.MPF', text: '' })
    const list = await listRecentPrograms()
    expect(list.map(p => [p.name, p.dir])).toEqual([['A.MPF', 'C:\\NC'], ['B.MPF', 'C:\\NC']])
    expect((await readRecentProgram('C:\\NC\\B.MPF')).text).toBe('G0 X2')
    await forgetRecentProgram('C:\\NC\\A.MPF')
    expect((await listRecentPrograms()).map(p => p.name)).toEqual(['B.MPF'])
    await forgetRecentProgram()
    expect(await listRecentPrograms()).toEqual([])
  })
})

describe('Recent files (browser)', () => {
  beforeEach(() => { delete window.electronAPI; localStorage.clear() })

  it('keeps the last VMID and the program texts in localStorage', async () => {
    await rememberFile('vmid', { name: 'm.vmid', path: null, text: '<VMID/>' })
    expect((await readLastVmid())?.text).toBe('<VMID/>')
    await rememberFile('gcode', { name: 'A.MPF', path: null, text: 'G0 X1' })
    await rememberFile('gcode', { name: 'B.MPF', path: null, text: 'G0 X2' })
    await rememberFile('gcode', { name: 'A.MPF', path: null, text: 'G0 X3' })
    const list = await listRecentPrograms()
    expect(list.map(p => p.name)).toEqual(['A.MPF', 'B.MPF'])
    expect((await readRecentProgram(list[0].ref)).text).toBe('G0 X3')
  })
})
