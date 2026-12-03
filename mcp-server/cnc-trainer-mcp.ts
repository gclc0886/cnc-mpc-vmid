import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { WebSocketServer, WebSocket } from 'ws'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type {
  BridgeMethod, BridgeParams, BridgeResult, BridgeControl, BridgeHello,
} from '../src/api/bridge-types.ts'

const BRIDGE_PORT = parseInt(process.env.CNC_BRIDGE_PORT ?? '3100')
const DEFAULT_TIMEOUT_MS = 10000
const PORT_RETRY_MS = 5000
/** How long a command waits for the app to (re)connect after this server took the port. */
const APP_WAIT_MS = 5000
const STARTED_AT = new Date().toISOString()

const log = (...args: unknown[]) => console.error('[cnc-mcp]', ...args)

// ═══════════════════════════════════════════════════════════════
//  WebSocket bridge to the app
//
//  Only one MCP server can own the port. A newer instance (new Claude Code
//  session) asks the current owner to release it ("takeover"); the owner then
//  stops serving. The app's "Сброс сессии" button sends `release` the same way.
//  A released server takes the port back on its next tool call (latest command
//  wins), so a session never needs a restart to get the trainer back.
//  Without the takeover, a server left behind by a closed session kept the port
//  and the new session silently had no connection to the app.
// ═══════════════════════════════════════════════════════════════

type BridgeState = 'starting' | 'listening' | 'port_busy' | 'released'

let state: BridgeState = 'starting'
let wss: WebSocketServer | null = null
let appClient: WebSocket | null = null
let requestId = 0
let retryTimer: NodeJS.Timeout | null = null
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

function rejectAllPending(reason: string) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer)
    p.reject(new Error(reason))
    pending.delete(id)
  }
}

function listen(): Promise<boolean> {
  return new Promise((done) => {
    const server = new WebSocketServer({ port: BRIDGE_PORT })
    server.once('listening', () => {
      wss = server
      state = 'listening'
      log(`WebSocket bridge listening on :${BRIDGE_PORT}`)
      done(true)
    })
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EADDRINUSE') log('WS error:', err.message)
      server.close()
      done(false)
    })
    server.on('connection', onConnection)
  })
}

function onConnection(ws: WebSocket) {
  ws.on('message', (data) => {
    let msg: { id?: number; result?: unknown; error?: string } & Partial<BridgeControl>
    try { msg = JSON.parse(data.toString()) } catch { return }

    if (msg.control === 'takeover' || msg.control === 'release') {
      log(msg.control === 'takeover'
        ? 'Another MCP server instance took over the bridge port — releasing it'
        : 'The app asked to reset the session — releasing the bridge port')
      release()
      return
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id)!
      pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(msg.error))
      else p.resolve(msg.result)
    }
  })

  // The app connects and waits for commands; a takeover client sends its message
  // immediately. Treat every connection as the app until it says otherwise.
  appClient = ws
  log('Client connected')
  const hello: BridgeHello = { control: 'hello', pid: process.pid, cwd: process.cwd(), startedAt: STARTED_AT }
  ws.send(JSON.stringify(hello))
  ws.on('close', () => {
    if (appClient === ws) {
      appClient = null
      rejectAllPending('Приложение отключилось во время выполнения команды')
      log('App disconnected')
    }
  })
}

/** Ask the instance currently holding the port to release it. */
function requestTakeover(): Promise<void> {
  return new Promise((done) => {
    const ws = new WebSocket(`ws://localhost:${BRIDGE_PORT}`)
    const finish = () => { try { ws.terminate() } catch { /* ignore */ } done() }
    const t = setTimeout(finish, 1500)
    ws.on('open', () => {
      const msg: BridgeControl = { control: 'takeover' }
      ws.send(JSON.stringify(msg))
    })
    ws.on('close', () => { clearTimeout(t); finish() })
    ws.on('error', () => { clearTimeout(t); finish() })
  })
}

/** Listen on the port, asking its current owner to release it if needed. */
async function acquirePort(): Promise<boolean> {
  if (await listen()) return true
  log(`Port ${BRIDGE_PORT} is busy — asking the previous instance to release it`)
  await requestTakeover()
  await new Promise(r => setTimeout(r, 300))
  return listen()
}

async function startBridge() {
  if (await acquirePort()) return
  state = 'port_busy'
  log(`Port ${BRIDGE_PORT} is still busy (an older server version or another program). Retrying every ${PORT_RETRY_MS / 1000}s.`)
  scheduleRetry()
}

function scheduleRetry() {
  if (retryTimer) return
  retryTimer = setInterval(async () => {
    if (state !== 'port_busy') return
    if (await listen()) {
      clearInterval(retryTimer!)
      retryTimer = null
    }
  }, PORT_RETRY_MS)
  retryTimer.unref()
}

function release() {
  state = 'released'
  if (retryTimer) { clearInterval(retryTimer); retryTimer = null }
  rejectAllPending('Мост передан другой сессии Claude Code')
  for (const c of wss?.clients ?? []) c.terminate()
  wss?.close()
  wss = null
  appClient = null
}

let reclaiming: Promise<void> | null = null

/** Before a command: take the port back if it was released, then wait for the app to connect. */
function ensureBridge(): Promise<void> {
  if (state === 'listening' && appClient?.readyState === WebSocket.OPEN) return Promise.resolve()
  reclaiming ??= (async () => {
    if (state === 'released' || state === 'port_busy') {
      log('Taking the bridge back for a command')
      if (await acquirePort()) {
        if (retryTimer) { clearInterval(retryTimer); retryTimer = null }
      } else {
        state = 'port_busy'
        scheduleRetry()
        return
      }
    }
    const until = Date.now() + APP_WAIT_MS
    while (Date.now() < until && !(appClient?.readyState === WebSocket.OPEN)) {
      await new Promise(r => setTimeout(r, 100))
    }
  })().finally(() => { reclaiming = null })
  return reclaiming
}

function notConnectedMessage(): string {
  switch (state) {
    case 'port_busy':
      return `Порт ${BRIDGE_PORT} занят другим процессом (вероятно, старый экземпляр cnc-trainer MCP). ` +
        `Найти: netstat -ano | findstr :${BRIDGE_PORT}, завершить: taskkill /PID <pid> /F. Сервер переподключится сам.`
    case 'released':
      return 'Мост к CNC Trainer у другой сессии Claude Code и вернуть его не удалось. Повторите команду.'
    default:
      return 'CNC Trainer не подключен. Запустите приложение (npm start или CNC-Trainer.bat) и дождитесь зелёной точки в тулбаре.'
  }
}

function sendCommand<M extends BridgeMethod>(
  method: M,
  params: BridgeParams<M>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<BridgeResult<M>> {
  return ensureBridge().then(() => new Promise((resolve, reject) => {
    if (state !== 'listening' || !appClient || appClient.readyState !== WebSocket.OPEN) {
      reject(new Error(notConnectedMessage()))
      return
    }
    const id = ++requestId
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`Timeout: приложение не ответило за ${timeoutMs} мс (${method})`))
    }, timeoutMs)
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
    appClient.send(JSON.stringify({ id, method, params }))
  }))
}

// ═══════════════════════════════════════════════════════════════
//  Helpers
// ═══════════════════════════════════════════════════════════════

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] })
const json = (v: unknown) => text(typeof v === 'string' ? v : JSON.stringify(v, null, 2))

/**
 * Read a text file whose encoding we don't control: SolidCAM VMIDs are often
 * ISO-8859-1, G-code from Russian setups is often Windows-1251.
 */
async function readTextFile(path: string, fallback: 'latin1' | 'windows-1251'): Promise<string> {
  const buf = await readFile(resolve(path))
  const head = buf.subarray(0, 200).toString('latin1')
  if (/encoding\s*=\s*"(ISO-8859-1|latin1)"/i.test(head)) return new TextDecoder('latin1').decode(buf)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '')
  } catch {
    return new TextDecoder(fallback).decode(buf)
  }
}

// ═══════════════════════════════════════════════════════════════
//  MCP tools
// ═══════════════════════════════════════════════════════════════

const server = new McpServer({ name: 'cnc-trainer', version: '1.1.0' })

// ===== Group A: State Reading =====

server.tool('get_machine_state', 'Get full machine state: name, category, axis positions, tool position (MCS/WCS as the control shows them, tip on the part, tip in machine space), limit violations, playback status', {},
  async () => json(await sendCommand('get_machine_state', {})))

server.tool('get_axis_positions', 'Get current values of all axes (mm/degrees)', {},
  async () => json(await sendCommand('get_axis_positions', {})))

server.tool('get_matrices', 'Get all world transformation matrices plus the relative Inv(Table)×Tool matrix (formatted 4x4)', {},
  async () => json(await sendCommand('get_matrices', {})))

server.tool('get_tool_position', 'Get tool position as a Sinumerik shows it: mcs = machine axis positions per letter X..C, wcs = workpiece coordinates per letter (programmed point: frame, work offset, tool length); plus part = tool tip in the part (table) frame that turns with the rotary axes, tipWorld = tool tip in machine space', {},
  async () => json(await sendCommand('get_tool_position', {})))

server.tool('get_config', 'Get full KinematicConfig JSON (devices, axes, combinations, channels, access patterns)', {},
  async () => json(await sendCommand('get_config', {})))

// ===== Group B: Machine Control =====

server.tool('load_preset', 'Load a machine preset', {
  key: z.enum(['3x', '4x', '5x_ac', '5x_bc', 'turn_mill']).describe('Preset key'),
}, async ({ key }) => json(await sendCommand('load_preset', { key })))

server.tool('load_vmid', 'Load VMID XML content into the simulator. Prefer load_vmid_file for files on disk.', {
  xml: z.string().describe('VMID XML content'),
}, async ({ xml }) => json(await sendCommand('load_vmid', { xml }, 30000)))

server.tool('load_vmid_file', 'Read a VMID file from disk (handles ISO-8859-1/UTF-8) and load it into the simulator', {
  path: z.string().describe('Absolute path to the .vmid file'),
}, async ({ path }) => {
  const xml = await readTextFile(path, 'latin1')
  return json(await sendCommand('load_vmid', { xml }, 30000))
})

server.tool('set_axis_value', 'Set a single axis position (jog: clamped to limits)', {
  name: z.string().describe('Axis name as in get_config (e.g. X, Y, Z, A, C-1)'),
  value: z.number().describe('Value in mm (linear) or degrees (rotary)'),
}, async ({ name, value }) => {
  await sendCommand('set_axis_value', { name, value })
  return text(`Set ${name} = ${value}`)
})

server.tool('set_axes', 'Set multiple axis positions at once (jog: clamped to limits)', {
  axes: z.record(z.string(), z.number()).describe('Object {axisName: value}'),
}, async ({ axes }) => {
  await sendCommand('set_axes', { axes })
  return text(`Set axes: ${JSON.stringify(axes)}`)
})

server.tool('reset_axes', 'Reset all axes to zero', {}, async () => {
  await sendCommand('reset_axes', {})
  return text('All axes reset to zero')
})

// ===== Group C: G-code =====

server.tool('load_gcode', 'Load G-code text into the editor. Prefer load_gcode_file for files on disk.', {
  gcode: z.string().describe('G-code program text'),
}, async ({ gcode }) => {
  await sendCommand('load_gcode', { gcode }, 30000)
  return text(`Loaded ${gcode.split('\n').length} lines of G-code`)
})

server.tool('load_gcode_file', 'Read a G-code file from disk (UTF-8 or Windows-1251) into the editor, optionally parse it', {
  path: z.string().describe('Absolute path to the program (.mpf, .spf, .nc, ...)'),
  parse: z.boolean().optional().describe('Parse after loading (default true)'),
}, async ({ path, parse }) => {
  const gcode = await readTextFile(path, 'windows-1251')
  await sendCommand('load_gcode', { gcode, path }, 30000)
  const lines = gcode.split('\n').length
  if (parse === false) return text(`Loaded ${lines} lines from ${path}`)
  const res = await sendCommand('parse_gcode', {}, 60000)
  return json({ path, lines, ...res })
})

server.tool('parse_gcode', 'Parse the current G-code and generate the tool path', {},
  async () => json(await sendCommand('parse_gcode', {}, 60000)))

// ===== Group D: Animation =====

server.tool('play_animation', 'Start animation playback', {}, async () => {
  await sendCommand('play_animation', {})
  return text('Animation started')
})

server.tool('pause_animation', 'Pause animation', {}, async () => {
  await sendCommand('pause_animation', {})
  return text('Animation paused')
})

server.tool('set_animation_step', 'Move the machine to a tool-path step and return the step info (source line, programmed and physical axis values, limit violations, TCP)', {
  step: z.number().int().min(0).describe('Step index'),
}, async ({ step }) => json(await sendCommand('set_animation_step', { step })))

server.tool('get_animation_state', 'Get current animation state', {},
  async () => json(await sendCommand('get_animation_state', {})))

server.tool('get_step_info', 'Inspect a tool-path step without moving the machine: source line, programmed X..C, mapped physical axes, limit violations. TCP is included only for the current step.', {
  step: z.number().int().min(0).optional().describe('Step index (default: current step)'),
}, async ({ step }) => json(await sendCommand('get_step_info', { step })))

// ===== Group E: Configuration =====

server.tool('update_axis_config', 'Modify axis properties (type, vector, offset, limits, center)', {
  axisName: z.string().describe('Axis name to update'),
  changes: z.object({
    type: z.enum(['linear', 'rotary', 'static']).optional(),
    vector: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
    offset: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
    limits: z.object({ min: z.number(), max: z.number() }).optional(),
    center: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  }).describe('Partial axis definition changes'),
}, async ({ axisName, changes }) => {
  await sendCommand('update_axis_config', { axisName, changes })
  return text(`Updated axis ${axisName}`)
})

server.tool('add_axis', 'Add a new axis to a device', {
  parentAxisName: z.string().describe('Parent axis name (empty string for a root axis of the device)'),
  deviceId: z.number().int().describe('Device ID from get_config (presets: 1 = spindle/turret, 2 = table)'),
  axis: z.object({
    name: z.string(),
    type: z.enum(['linear', 'rotary', 'static']),
    vector: z.object({ x: z.number(), y: z.number(), z: z.number() }),
    limits: z.object({ min: z.number(), max: z.number() }),
  }).describe('New axis definition'),
}, async ({ parentAxisName, deviceId, axis }) => {
  const fullAxis = { ...axis, id: Date.now(), homeRef: 0 }
  await sendCommand('add_axis', { parentAxisName, deviceId, axis: fullAxis })
  return text(`Added axis ${axis.name}`)
})

server.tool('add_device', 'Add a new device (spindle/table) with axes', {
  device: z.object({
    name: z.string().describe('Device name, e.g. "Spindle 2"'),
    type: z.enum(['spindle', 'table']).describe('Device type'),
    axes: z.array(z.object({
      name: z.string(),
      type: z.enum(['linear', 'rotary', 'static']),
      vector: z.object({ x: z.number(), y: z.number(), z: z.number() }),
      limits: z.object({ min: z.number(), max: z.number() }),
    })).describe('Root axes for this device'),
  }).describe('Device definition'),
}, async ({ device }) => {
  await sendCommand('add_device', { device })
  return text(`Added device ${device.name} (${device.type}) with ${device.axes.length} axes`)
})

server.tool('remove_axis', 'Remove an axis from the configuration', {
  axisName: z.string().describe('Axis name to remove'),
}, async ({ axisName }) => {
  await sendCommand('remove_axis', { axisName })
  return text(`Removed axis ${axisName}`)
})

// ===== Group F: Setup =====

const offsetShape = z.object({
  x: z.number().optional(), y: z.number().optional(), z: z.number().optional(),
  a: z.number().optional(), b: z.number().optional(), c: z.number().optional(),
})

server.tool('get_setup', 'Get work offsets (G54…G57, machine values), the auto G54 for this machine, the tool table and what the current program uses', {},
  async () => json(await sendCommand('get_setup', {})))

server.tool('set_work_offset', 'Set a settable work offset (machine values). Only the given axes change. The program is re-simulated at the current step.', {
  name: z.string().describe('G54, G55, G56, G57 or G505…'),
  offset: offsetShape.describe('Axis values, e.g. {"x": 100, "z": -300}'),
}, async ({ name, offset }) => json(await sendCommand('set_work_offset', { name, offset })))

server.tool('set_tool', 'Set or remove a tool-table entry. Key = T value as text ("1", "INSTRUMENT_2"); Fanuc: H number under G43. Length acts along the tool axis of the working plane; radius is display-only.', {
  key: z.string().describe('Tool key'),
  length: z.number().optional().describe('Tool length L1, mm'),
  radius: z.number().optional().describe('Tool radius, mm'),
  remove: z.boolean().optional().describe('Delete the entry'),
}, async (p) => json(await sendCommand('set_tool', p)))

// ===== Group G: Machine structure =====

server.tool('list_combinations', 'List sub-machines (combinations) with the programmed-letter → physical-axis mapping of each, and the active one', {},
  async () => json(await sendCommand('list_combinations', {})))

server.tool('set_active_combination', 'Select the sub-machine used to map program X..C to physical axes. The program is re-simulated at the current step.', {
  id: z.number().int().describe('Combination id from list_combinations'),
}, async ({ id }) => json(await sendCommand('set_active_combination', { id })))

server.tool('get_channels', 'Get channels and access patterns (axis exchange) of the loaded VMID', {},
  async () => json(await sendCommand('get_channels', {})))

server.tool('export_vmid', 'Export the current machine as VMID XML (Ver 58). Without `path` returns the XML; with `path` writes a NEW file (refuses to overwrite unless overwrite=true). Note: the export does not yet keep every VMID detail (options, cycles, stations) — never overwrite a production VMID with it.', {
  path: z.string().optional().describe('Absolute path of the .vmid file to write'),
  overwrite: z.boolean().optional().describe('Allow replacing an existing file'),
}, async ({ path, overwrite }) => {
  const { name, xml } = await sendCommand('export_vmid', {})
  if (!path) return text(xml)
  const target = resolve(path)
  try {
    await writeFile(target, xml, { encoding: 'utf-8', flag: overwrite ? 'w' : 'wx' })
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err.code === 'EEXIST') throw new Error(`${target} already exists — pass overwrite=true to replace it`)
    throw e
  }
  return text(`Exported "${name}" to ${target} (${xml.length} bytes)`)
})

// ===== Group H: Program analysis / playback =====

server.tool('get_diagnostics', 'All diagnostics for the current program on the current machine (interpreter, unmapped axes, limit violations, kinematics)', {
  severity: z.enum(['error', 'warning', 'info']).optional().describe('Only this severity'),
}, async ({ severity }) => json(await sendCommand('get_diagnostics', { severity })))

server.tool('find_limit_violations', 'Axes that leave their travel limits anywhere in the program: worst value, sample count, first step and source line', {},
  async () => json(await sendCommand('find_limit_violations', {})))

server.tool('run_to_line', 'Pause and move the machine to the first motion at or after a source line; returns the step info', {
  line: z.number().int().min(1).describe('1-based line number in the program'),
}, async ({ line }) => json(await sendCommand('run_to_line', { line })))

server.tool('set_playback_speed', 'Playback speed as a multiple of real program time', {
  speed: z.number().describe('1, 5, 20, 100 or 500'),
}, async ({ speed }) => json(await sendCommand('set_playback_speed', { speed })))

// ===== Group I: Teaching =====

server.tool('explain_chain', 'Forward kinematics explained at the current machine state: every node of the workpiece and tool chains with its local transform formula (offset · motion), local matrix, accumulated world origin/rotation; the tool-length step and the relative matrix Inv(table) · tool tip', {},
  async () => json(await sendCommand('explain_chain', {})))

server.tool('compare_without_transformations', 'Run the current program as if TRAORI/CYCLE800 were absent and report the largest tool-tip difference on the part (and where). show=true draws that trace dashed in the viewport; show=false hides it.', {
  show: z.boolean().optional(),
}, async ({ show }) => json(await sendCommand('compare_without_transformations', { show })))

// ===== Group J: View =====

server.tool('set_panel', 'Open a side panel tab (controls, setup, ranges, programs, learn, configurator); optionally highlight a chain node by axis name (null clears)', {
  panel: z.enum(['controls', 'setup', 'ranges', 'programs', 'learn', 'configurator']),
  node: z.string().nullable().optional().describe('Axis name to highlight in 3D, e.g. "A"'),
}, async ({ panel, node }) => {
  await sendCommand('set_panel', { panel, node })
  return text(`Panel: ${panel}${node ? `, highlighted ${node}` : ''}`)
})

server.tool('set_camera_view', 'Move the 3D camera: iso, front, top, right, left, or fit (frame the tool path, keep direction)', {
  view: z.enum(['iso', 'front', 'top', 'right', 'left', 'fit']),
}, async ({ view }) => {
  await sendCommand('set_camera_view', { view })
  return text(`Camera: ${view}`)
})

server.tool('capture_screenshot', 'Capture the CNC Trainer window as an image (Electron only)', {
  width: z.number().int().min(200).max(4000).optional().describe('Max image width in px (default 1200)'),
}, async ({ width }) => {
  const res = await sendCommand('capture_screenshot', { width }, 15000)
  return { content: [{ type: 'image' as const, data: res.data, mimeType: res.mimeType }] }
})

// ═══════════════════════════════════════════════════════════════
//  Lifecycle
// ═══════════════════════════════════════════════════════════════

let shuttingDown = false
function shutdown(reason: string) {
  if (shuttingDown) return
  shuttingDown = true
  log(`Shutting down (${reason})`)
  release()
  // Give ws a moment to close sockets, then exit regardless
  setTimeout(() => process.exit(0), 200).unref()
}

async function main() {
  const transport = new StdioServerTransport()
  // Exit when Claude Code closes our stdio; otherwise the WS server keeps the
  // process (and port 3100) alive after the session ends.
  transport.onclose = () => shutdown('stdio closed')
  process.stdin.on('end', () => shutdown('stdin ended'))
  process.stdin.on('close', () => shutdown('stdin closed'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  await server.connect(transport)
  log('MCP server running on stdio')
  await startBridge()
}

main().catch((err) => {
  log('Fatal:', err)
  process.exit(1)
})
