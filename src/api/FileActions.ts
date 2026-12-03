import { parseVMID } from '../engine/VMIDLoader'
import { useMachineStore } from '../store/useMachineStore'
import {
  pickFile, rememberFile, readLastVmid, forgetLastVmid, readRecentProgram, type OpenedFile,
} from './RecentFiles'

/** File actions of the UI: open dialogs, history, start-up machine. Errors go to alert / console. */

function loadVmidText(file: OpenedFile) {
  const config = parseVMID(file.text)
  useMachineStore.getState().loadConfig(config)
}

/** Open dialog → load the VMID; it becomes the machine loaded on the next start. */
export async function openVmidDialog(): Promise<void> {
  try {
    const file = await pickFile('vmid')
    if (!file) return
    loadVmidText(file)
    await rememberFile('vmid', file)
  } catch (err) {
    console.error('Failed to load VMID:', err)
    alert(`Error loading VMID: ${err instanceof Error ? err.message : err}`)
  }
}

let startupDone = false

/**
 * Load the last VMID once, when the app starts with no machine. Returns why it was not
 * loaded (for the toolbar), null if it loaded or there was nothing to load.
 */
export async function loadStartupVmid(): Promise<string | null> {
  if (startupDone) return null
  startupDone = true
  let file: OpenedFile | null
  try {
    file = await readLastVmid()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[startup] last VMID not loaded:', msg)
    return `Последний VMID не загружен: ${msg}`
  }
  if (!file) return null
  // A machine may have arrived meanwhile (MCP load_vmid_file / preset click): keep it
  if (useMachineStore.getState().chain) return null
  try {
    loadVmidText(file)
    return null
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[startup] last VMID failed to parse:', msg)
    await forgetLastVmid()
    return `Последний VMID (${file.name}) не разобран: ${msg}`
  }
}

function openProgramFile(file: OpenedFile) {
  useMachineStore.getState().openProgram(file)
}

/** Open dialog → program into the editor, parsed; goes on top of the history. */
export async function openProgramDialog(): Promise<void> {
  try {
    const file = await pickFile('gcode')
    if (!file) return
    openProgramFile(file)
    await rememberFile('gcode', file)
    useMachineStore.getState().bumpRecent()
  } catch (err) {
    console.error('Failed to open program:', err)
    alert(`Error opening program: ${err instanceof Error ? err.message : err}`)
  }
}

/** Open a program from the history (re-read from disk) and move it to the top. */
export async function openRecentProgram(ref: string): Promise<void> {
  try {
    const file = await readRecentProgram(ref)
    openProgramFile(file)
    await rememberFile('gcode', file)
    useMachineStore.getState().bumpRecent()
  } catch (err) {
    console.error('Failed to open program:', err)
    alert(`Error opening program: ${err instanceof Error ? err.message : err}`)
  }
}
