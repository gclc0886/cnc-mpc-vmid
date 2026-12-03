import type {
  BridgeCommand, BridgeResponse, BridgeMethod, BridgeParams, BridgeResult, StepInfo, SetupInfo, CombinationsInfo,
  ToolPositionInfo, BridgeControl, BridgeHello,
} from './bridge-types'
import { useMachineStore, INITIAL_WORK_OFFSET, PLAYBACK_SPEEDS, CAMERA_VIEWS, SIDE_TABS, cncCoordinatesOf } from '../store/useMachineStore'
import type { CameraView, SideTab } from '../store/useMachineStore'
import { parseVMID, exportVMID } from '../engine/VMIDLoader'
import { checkAxisLimit } from '../engine/KinematicChain'
import type { LimitViolation } from '../engine/KinematicChain'
import { mapPointToAxes, describeMapping, buildAxisMapping } from '../engine/AxisMapping'
import { explainChain } from '../engine/ChainExplain'

/** 3100 by default; `?bridgePort=NNNN` (set by Electron from CNC_BRIDGE_PORT) overrides it. */
const BRIDGE_PORT = (() => {
  const p = Number(new URLSearchParams(window.location.search).get('bridgePort'))
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : 3100
})()
const RECONNECT_BASE_MS = 1000
// Short cap: after "Сброс сессии" a server appears only when a session sends a command,
// and that command waits for the app (APP_WAIT_MS in the MCP server).
const RECONNECT_MAX_MS = 2000

let ws: WebSocket | null = null
let reconnectDelay = RECONNECT_BASE_MS
let initialized = false

/** Which Claude Code session (its MCP server) holds the bridge, from the server's hello. */
export type BridgeOwner = Omit<BridgeHello, 'control'>
export interface BridgeStatus {
  connected: boolean
  owner: BridgeOwner | null
}

// Connection state callback for UI
type ConnectionListener = (status: BridgeStatus) => void
const listeners = new Set<ConnectionListener>()
let status: BridgeStatus = { connected: false, owner: null }

export function onConnectionChange(fn: ConnectionListener) {
  listeners.add(fn)
  fn(status)
  return () => { listeners.delete(fn) }
}

function notifyListeners(next: Partial<BridgeStatus>) {
  status = { ...status, ...next }
  for (const fn of listeners) fn(status)
}

function connect() {
  try {
    ws = new WebSocket(`ws://localhost:${BRIDGE_PORT}`)
  } catch {
    scheduleReconnect()
    return
  }

  ws.onopen = () => {
    console.log('[bridge] Connected to MCP server')
    reconnectDelay = RECONNECT_BASE_MS
    notifyListeners({ connected: true })
  }

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data as string) as BridgeCommand | BridgeHello
      if ('control' in msg) {
        if (msg.control === 'hello') {
          const { pid, cwd, startedAt } = msg
          notifyListeners({ owner: { pid, cwd, startedAt } })
        }
        return
      }
      void handleCommand(msg)
    } catch (e) {
      console.error('[bridge] Bad message:', e)
    }
  }

  ws.onclose = () => {
    console.log('[bridge] Disconnected')
    notifyListeners({ connected: false, owner: null })
    scheduleReconnect()
  }

  ws.onerror = () => {
    // onclose will fire after this
  }
}

function scheduleReconnect() {
  setTimeout(() => {
    connect()
  }, reconnectDelay)
  reconnectDelay = Math.min(reconnectDelay * 1.5, RECONNECT_MAX_MS)
}

function send(response: BridgeResponse) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(response))
  }
}

// --- Command Dispatcher ---

async function handleCommand(cmd: BridgeCommand) {
  const { id, method, params } = cmd
  try {
    const handler = handlers[method] as ((p: unknown) => unknown) | undefined
    if (!handler) throw new Error(`Unknown method: ${method}`)
    const result = await handler(params ?? {})
    send({ id, result })
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    send({ id, error: msg })
  }
}

const store = () => useMachineStore.getState()

function requireChain() {
  const { chain } = store()
  if (!chain) throw new Error('No machine loaded')
  return chain
}

function formatMatrixRows(m: number[]): string[] {
  const rows: string[] = []
  for (let r = 0; r < 4; r++) {
    rows.push('| ' + [0, 1, 2, 3].map(c => m[r * 4 + c].toFixed(4).padStart(9)).join(' ') + ' |')
  }
  return rows
}

function toolPosition(): ToolPositionInfo {
  requireChain()
  const c = cncCoordinatesOf(store())!
  const v3 = ([x, y, z]: [number, number, number]) => ({ x, y, z })
  return { mcs: c.mcs, wcs: c.wcs, part: v3(c.part), tipWorld: v3(c.tipWorld) }
}

/** Everything about one playback step, computed without moving the machine. */
function buildStepInfo(stepArg?: number): StepInfo {
  const s = store()
  const chain = requireChain()
  const total = s.toolPath.length
  if (total === 0) throw new Error('No tool path — call parse_gcode first')
  const step = stepArg ?? s.currentStep
  if (!Number.isInteger(step) || step < 0 || step >= total) {
    throw new Error(`Step ${step} out of range 0..${total - 1}`)
  }
  const pt = s.toolPath[step]
  const block = s.parsedBlocks[pt.blockIndex]
  const mapping = s.axisMapping
  const axes = mapping ? mapPointToAxes(pt, mapping) : {}
  const violations: LimitViolation[] = []
  for (const [name, value] of Object.entries(axes)) {
    const node = chain.nodes.get(name)
    const v = node && checkAxisLimit(node.axis, value)
    if (v) violations.push(v)
  }
  const combo = s.config?.combinations?.find(c => c.id === s.activeCombinationId)
  return {
    step,
    totalSteps: total,
    blockIndex: pt.blockIndex,
    line: block?.line ?? null,
    source: block?.raw ?? null,
    rapid: pt.rapid,
    feed: pt.feed,
    time: pt.t,
    programmed: { X: pt.x, Y: pt.y, Z: pt.z, A: pt.a, B: pt.b, C: pt.c },
    machine: { X: pt.mx, Y: pt.my, Z: pt.mz, A: pt.ma, B: pt.mb, C: pt.mc },
    tool: { length: pt.toolLen, radius: pt.toolRadius },
    axes,
    mapping: mapping ? describeMapping(mapping) : {},
    activeCombination: combo ? { id: combo.id, name: combo.name } : null,
    limitViolations: violations,
    tcp: step === s.currentStep ? toolPosition() : null,
  }
}

function combinationsInfo(): CombinationsInfo {
  const { config, chain, activeCombinationId } = store()
  if (!config || !chain) throw new Error('No machine loaded')
  return {
    active: activeCombinationId,
    combinations: config.combinations.map(c => ({
      id: c.id, name: c.name, turretId: c.turretId, tableId: c.tableId,
      mapping: describeMapping(buildAxisMapping(config, chain, c.id)),
    })),
  }
}

function setupInfo(): SetupInfo {
  const s = store()
  return {
    workOffsets: s.workOffsets,
    autoWorkOffset: s.autoWorkOffset,
    initialWorkOffset: INITIAL_WORK_OFFSET,
    tools: s.tools,
    toolsUsed: s.toolsUsed,
    workOffsetsUsed: s.workOffsetsUsed,
  }
}

type Handlers = {
  [M in BridgeMethod]: (params: BridgeParams<M>) => BridgeResult<M> | Promise<BridgeResult<M>>
}

const handlers: Handlers = {
  // --- State reading ---

  get_machine_state: () => {
    const s = store()
    const { chain } = s
    return {
      name: s.machineName,
      info: s.machineInfo,
      category: chain?.machineCategory ?? null,
      positions: chain?.getAllPositions() ?? {},
      toolTip: chain ? toolPosition() : null,
      limitViolations: chain?.getLimitViolations() ?? [],
      activeCombinationId: s.activeCombinationId,
      gcode: s.gcode.substring(0, 200) + (s.gcode.length > 200 ? '...' : ''),
      animationStep: s.currentStep,
      totalSteps: s.toolPath.length,
      isPlaying: s.isPlaying,
    }
  },

  get_axis_positions: () => store().chain?.getAllPositions() ?? {},

  get_matrices: () => {
    const chain = store().chain
    if (!chain) return 'No machine loaded'
    const lines: string[] = []
    for (const { name, matrix } of chain.getAllMatrices()) {
      lines.push(`=== ${name} (world) ===`, ...formatMatrixRows(matrix.data), '')
    }
    lines.push('=== Relative (Inv(Table) × Spindle) ===', ...formatMatrixRows(chain.getRelativeMatrix().data))
    return lines.join('\n')
  },

  get_tool_position: () => (store().chain ? toolPosition() : { error: 'No machine loaded' }),

  get_config: () => store().config,

  // --- Machine control ---

  load_preset: ({ key }) => {
    store().loadPreset(key)
    if (!store().config) throw new Error(`Unknown preset: ${key}`)
    return { success: true, name: store().machineName }
  },

  load_vmid: ({ xml }) => {
    const cfg = parseVMID(xml)
    store().loadConfig(cfg)
    return { success: true, name: cfg.name, axes: cfg.axisCount, combinations: cfg.combinations.length }
  },

  set_axis_value: ({ name, value }) => {
    if (!requireChain().nodes.has(name)) throw new Error(`Unknown axis: ${name}`)
    store().setAxisValue(name, value)
    return { success: true }
  },

  set_axes: ({ axes }) => {
    const chain = requireChain()
    const unknown = Object.keys(axes).filter(n => !chain.nodes.has(n))
    if (unknown.length) throw new Error(`Unknown axes: ${unknown.join(', ')}`)
    chain.setAxisValues(axes)
    store().bumpVersion()
    return { success: true }
  },

  reset_axes: () => {
    store().resetAxes()
    return { success: true }
  },

  // --- G-code ---

  load_gcode: ({ gcode, path }) => {
    const name = path ? path.split(/[\\/]/).pop() ?? path : null
    useMachineStore.setState({ gcode, gcodeFile: name ? { name, path: path ?? null, text: gcode } : null })
    return { success: true }
  },

  parse_gcode: () => {
    store().parseGcode()
    const s = store()
    return {
      totalSteps: s.toolPath.length,
      blocks: s.parsedBlocks.length,
      duration: s.programDuration,
      dialect: s.gcodeDialect,
      errors: s.diagnostics.filter(d => d.severity === 'error').length,
      warnings: s.diagnostics.filter(d => d.severity === 'warning').length,
      diagnostics: s.diagnostics.slice(0, 50),
    }
  },

  // --- Animation ---

  play_animation: () => {
    store().setIsPlaying(true)
    return { success: true }
  },

  pause_animation: () => {
    store().setIsPlaying(false)
    return { success: true }
  },

  set_animation_step: ({ step }) => {
    const info = buildStepInfo(step) // validates range
    store().setIsPlaying(false)
    store().applyStep(step)
    return { ...info, tcp: toolPosition() }
  },

  get_animation_state: () => {
    const s = store()
    return { currentStep: s.currentStep, totalSteps: s.toolPath.length, isPlaying: s.isPlaying }
  },

  get_step_info: ({ step }) => buildStepInfo(step),

  // --- Configuration ---

  update_axis_config: ({ axisName, changes }) => {
    store().updateAxis(axisName, changes)
    return { success: true }
  },

  add_axis: ({ parentAxisName, deviceId, axis }) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store().addAxis(parentAxisName, deviceId, axis as any)
    return { success: true }
  },

  add_device: ({ device }) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store().addDevice(device as any)
    return { success: true }
  },

  remove_axis: ({ axisName }) => {
    store().removeAxis(axisName)
    return { success: true }
  },

  // --- Setup ---

  get_setup: () => setupInfo(),

  set_work_offset: ({ name, offset }) => {
    if (!/^G(5[4-7]|5\d\d)$/.test(name)) throw new Error(`Unknown work offset ${name} (use G54…G57, G505…)`)
    const cur = store().workOffsets[name] ?? { x: 0, y: 0, z: 0, a: 0, b: 0, c: 0 }
    store().setWorkOffset(name, { ...cur, ...offset })
    return setupInfo()
  },

  set_tool: ({ key, length, radius, remove }) => {
    if (!key) throw new Error('Tool key is required (T value as text, e.g. "1" or "INSTRUMENT_2")')
    if (remove) store().setTool(key, null)
    else {
      const cur = store().tools[key] ?? { length: 0, radius: 0 }
      store().setTool(key, { length: length ?? cur.length, radius: radius ?? cur.radius })
    }
    return setupInfo()
  },

  // --- Machine structure ---

  list_combinations: () => combinationsInfo(),

  set_active_combination: ({ id }) => {
    const { config } = store()
    if (!config?.combinations.some(c => c.id === id)) {
      throw new Error(`No combination with id ${id}. Available: ${config?.combinations.map(c => `${c.id} (${c.name})`).join(', ') || 'none'}`)
    }
    store().setActiveCombination(id)
    return combinationsInfo()
  },

  get_channels: () => {
    const { config } = store()
    return { channels: config?.channels ?? [], accessPatterns: config?.accessPatterns ?? [] }
  },

  export_vmid: () => {
    const { config } = store()
    if (!config) throw new Error('No machine loaded')
    return { name: config.name, xml: exportVMID(config) }
  },

  // --- Program analysis / playback ---

  get_diagnostics: ({ severity }) => {
    const d = store().diagnostics
    return {
      errors: d.filter(x => x.severity === 'error').length,
      warnings: d.filter(x => x.severity === 'warning').length,
      items: severity ? d.filter(x => x.severity === severity) : d,
    }
  },

  find_limit_violations: () => {
    const { pathKin, toolPath, parsedBlocks } = store()
    if (!pathKin) throw new Error('No tool path — call parse_gcode first')
    return {
      violations: pathKin.limits.map(l => {
        const block = parsedBlocks[toolPath[l.firstStep]?.blockIndex ?? -1]
        return { ...l, line: block?.line ?? null, source: block?.raw ?? null }
      }),
    }
  },

  run_to_line: ({ line }) => {
    const step = store().jumpToLine(line)
    if (step < 0) throw new Error(`No motion at or after line ${line}`)
    return { ...buildStepInfo(step), tcp: toolPosition() }
  },

  set_playback_speed: ({ speed }) => {
    const allowed = [...PLAYBACK_SPEEDS] as number[]
    if (!allowed.includes(speed)) throw new Error(`Speed must be one of ${allowed.join(', ')} (× real time)`)
    store().setPlaybackSpeed(speed)
    return { speed, allowed }
  },

  // --- Teaching ---

  explain_chain: () => {
    const ex = explainChain(requireChain())
    const t = (m: { getTranslation(): [number, number, number] }) => m.getTranslation().map(v => +v.toFixed(4))
    return {
      devices: ex.devices.map(d => ({
        name: d.name, type: d.type,
        steps: d.steps.map(s => ({
          axis: s.name, type: s.type, value: s.value, formula: s.formula,
          worldOrigin: t(s.world), worldRotation: { angle: +s.rotation.angle.toFixed(4), axis: s.rotation.axis },
          local: s.local.data.map(v => +v.toFixed(6)),
        })),
      })),
      tool: ex.tool ? { length: ex.tool.length, axis: ex.tool.axis, tipOrigin: t(ex.tool.tip) } : null,
      relative: ex.relative ? { formula: 'Inv(W_table) · W_tip', origin: t(ex.relative), matrix: ex.relative.data.map(v => +v.toFixed(6)) } : null,
    }
  },

  compare_without_transformations: ({ show }) => {
    const s0 = store()
    if (s0.toolPath.length === 0) throw new Error('No tool path — call parse_gcode first')
    if (!s0.compareTransform || show !== undefined) s0.setCompareTransform(show ?? true)
    const s = store()
    const st = s.compareStats
    const block = st ? s.parsedBlocks[s.toolPath[st.step]?.blockIndex ?? -1] : undefined
    return {
      hasTransformations: s.hasTransformations,
      maxDeviation: st ? st.maxDev : null,
      step: st ? st.step : null,
      line: st ? st.line : null,
      source: block?.raw ?? null,
    }
  },

  // --- View ---

  set_panel: ({ panel, node }) => {
    if (!(SIDE_TABS as string[]).includes(panel)) throw new Error(`Panel must be one of ${SIDE_TABS.join(', ')}`)
    store().setSideTab(panel as SideTab)
    if (node !== undefined) {
      if (node !== null && !requireChain().nodes.has(node)) throw new Error(`Unknown axis: ${node}`)
      store().setSelectedNode(node)
    }
    return { success: true }
  },

  set_camera_view: ({ view }) => {
    if (!(CAMERA_VIEWS as string[]).includes(view)) throw new Error(`View must be one of ${CAMERA_VIEWS.join(', ')}`)
    store().requestCameraView(view as CameraView)
    return { success: true }
  },

  capture_screenshot: async ({ width }) => {
    const api = window.electronAPI
    if (!api?.capturePage) throw new Error('Screenshots are available only in the Electron app')
    const res = await api.capturePage({ width })
    if ('error' in res) throw new Error(res.error)
    return { mimeType: 'image/jpeg', ...res }
  },
}

// --- Public API ---

export function initBridge() {
  if (initialized) return
  initialized = true
  connect()
}

/**
 * "Сброс сессии": the MCP server holding the bridge lets it go; the Claude Code session
 * that sends the next command takes it (a server that predates this ignores the request).
 */
export function releaseBridgeSession() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    const msg: BridgeControl = { control: 'release' }
    ws.send(JSON.stringify(msg))
  }
  reconnectDelay = RECONNECT_BASE_MS
}

export function isBridgeConnected(): boolean {
  return ws !== null && ws.readyState === WebSocket.OPEN
}
