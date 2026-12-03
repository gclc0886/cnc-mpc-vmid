/**
 * Contract between the MCP server (mcp-server/cnc-trainer-mcp.ts) and the app
 * (src/api/BridgeClient.ts). Both sides import these types, so adding a method
 * here forces a matching handler in BridgeClient (compile-time exhaustive).
 *
 * Type-only module: no runtime imports, safe to import from the Node MCP server.
 */

type Vec3 = { x: number; y: number; z: number }

/**
 * Tool position as the control shows it.
 * mcs / wcs: per programmed letter (X..C) that has a physical axis — machine axis positions
 * and workpiece coordinates (programmed point: frame, work offset, tool length).
 * part: tool tip in the part (table leaf) frame, turns with the rotary table, no work offset.
 * tipWorld: tool tip in machine space.
 */
export interface ToolPositionInfo {
  mcs: Record<string, number>
  wcs: Record<string, number>
  part: Vec3
  tipWorld: Vec3
}
type Ok = { success: true }
type NoParams = Record<string, never>

export interface LimitViolationInfo {
  axis: string
  value: number
  min: number
  max: number
}

export interface StepInfo {
  step: number
  totalSteps: number
  /** Index into parsed blocks, and the 1-based source line it came from. */
  blockIndex: number
  line: number | null
  source: string | null
  rapid: boolean
  /** Effective path speed: mm/min (deg/min for pure rotary moves). */
  feed: number
  /** Program time at this step, seconds. */
  time: number
  /** Programmed coordinates at this step (as interpolated from the G-code). */
  programmed: { X: number; Y: number; Z: number; A: number; B: number; C: number }
  /** Machine values per letter after frame, work offset and tool length. */
  machine: { X: number; Y: number; Z: number; A: number; B: number; C: number }
  /** Active tool length / radius. */
  tool: { length: number; radius: number }
  /** Physical axis values the active sub-machine maps them to. */
  axes: Record<string, number>
  /** Which physical axis each programmed letter drives (null = not driven). */
  mapping: Record<string, string | null>
  activeCombination: { id: number; name: string } | null
  limitViolations: LimitViolationInfo[]
  /** Tool position, only when `step` is the step currently applied to the machine. */
  tcp: ToolPositionInfo | null
}

export interface DiagnosticInfo {
  line: number
  severity: 'error' | 'warning' | 'info'
  message: string
}

export interface ParseSummary {
  totalSteps: number
  blocks: number
  /** Estimated program time, seconds. */
  duration: number
  dialect: string | null
  errors: number
  warnings: number
  /** First diagnostics (up to 50), sorted by line. */
  diagnostics: DiagnosticInfo[]
}

export interface CombinationsInfo {
  active: number | null
  combinations: {
    id: number
    name: string
    turretId: number
    tableId: number
    /** Programmed letter → physical axis for this sub-machine. */
    mapping: Record<string, string | null>
  }[]
}

export interface LimitSummaryInfo {
  axis: string
  min: number
  max: number
  /** Value furthest outside the range. */
  worst: number
  /** Samples out of range. */
  count: number
  firstStep: number
  line: number | null
  source: string | null
}

export interface Offset6 { x: number; y: number; z: number; a: number; b: number; c: number }

export interface SetupInfo {
  /** Settable work offsets in machine values. */
  workOffsets: Record<string, Offset6>
  /** G54 that puts program zero on the workpiece origin of the current machine. */
  autoWorkOffset: Offset6
  /** Work offset active at program start. */
  initialWorkOffset: string
  tools: Record<string, { length: number; radius: number }>
  /** Used by the current program. */
  toolsUsed: string[]
  workOffsetsUsed: string[]
}

/** method → { params, result } */
export interface BridgeMethods {
  // --- State reading ---
  get_machine_state: { params: NoParams; result: unknown }
  get_axis_positions: { params: NoParams; result: Record<string, number> }
  get_matrices: { params: NoParams; result: string }
  get_tool_position: { params: NoParams; result: ToolPositionInfo | { error: string } }
  get_config: { params: NoParams; result: unknown }

  // --- Machine control ---
  load_preset: { params: { key: string }; result: { success: true; name: string } }
  load_vmid: { params: { xml: string }; result: { success: true; name: string; axes: number; combinations: number } }
  set_axis_value: { params: { name: string; value: number }; result: Ok }
  set_axes: { params: { axes: Record<string, number> }; result: Ok }
  reset_axes: { params: NoParams; result: Ok }

  // --- G-code ---
  /** `path`: file the text was read from (shown in the editor header). */
  load_gcode: { params: { gcode: string; path?: string }; result: Ok }
  parse_gcode: { params: NoParams; result: ParseSummary }

  // --- Animation ---
  play_animation: { params: NoParams; result: Ok }
  pause_animation: { params: NoParams; result: Ok }
  set_animation_step: { params: { step: number }; result: StepInfo }
  get_animation_state: { params: NoParams; result: { currentStep: number; totalSteps: number; isPlaying: boolean } }
  get_step_info: { params: { step?: number }; result: StepInfo }

  // --- Configuration ---
  update_axis_config: { params: { axisName: string; changes: Record<string, unknown> }; result: Ok }
  add_axis: { params: { parentAxisName: string; deviceId: number; axis: Record<string, unknown> }; result: Ok }
  add_device: { params: { device: Record<string, unknown> }; result: Ok }
  remove_axis: { params: { axisName: string }; result: Ok }

  // --- Setup (work offsets, tool table) ---
  get_setup: { params: NoParams; result: SetupInfo }
  /** Partial update: only the given axes change. Re-simulates the program. */
  set_work_offset: { params: { name: string; offset: Partial<Offset6> }; result: SetupInfo }
  /** length/radius update; remove=true deletes the entry. Re-simulates the program. */
  set_tool: { params: { key: string; length?: number; radius?: number; remove?: boolean }; result: SetupInfo }

  // --- Machine structure ---
  list_combinations: { params: NoParams; result: CombinationsInfo }
  set_active_combination: { params: { id: number }; result: CombinationsInfo }
  get_channels: { params: NoParams; result: { channels: unknown[]; accessPatterns: unknown[] } }
  /** VMID XML of the current machine (Ver 58 export; lossy for some VMID content). */
  export_vmid: { params: NoParams; result: { name: string; xml: string } }

  // --- Program analysis / playback ---
  get_diagnostics: { params: { severity?: 'error' | 'warning' | 'info' }; result: { errors: number; warnings: number; items: DiagnosticInfo[] } }
  find_limit_violations: { params: NoParams; result: { violations: LimitSummaryInfo[] } }
  run_to_line: { params: { line: number }; result: StepInfo }
  set_playback_speed: { params: { speed: number }; result: { speed: number; allowed: number[] } }

  // --- Teaching ---
  /** Forward kinematics explained node by node at the current machine state. */
  explain_chain: { params: NoParams; result: unknown }
  compare_without_transformations: {
    params: { show?: boolean }
    result: { hasTransformations: boolean; maxDeviation: number | null; step: number | null; line: number | null; source: string | null }
  }

  // --- View ---
  set_camera_view: { params: { view: string }; result: Ok }
  /** Open a side panel tab; optionally highlight a chain node (axis name) in 3D and in Learn. */
  set_panel: { params: { panel: string; node?: string | null }; result: Ok }
  /** JPEG of the app window, base64 (Electron only). */
  capture_screenshot: { params: { width?: number }; result: { mimeType: 'image/jpeg'; data: string; width: number; height: number } }
}

export type BridgeMethod = keyof BridgeMethods
export type BridgeParams<M extends BridgeMethod> = BridgeMethods[M]['params']
export type BridgeResult<M extends BridgeMethod> = BridgeMethods[M]['result']

/** Command sent from MCP server to the app via WebSocket */
export interface BridgeCommand<M extends BridgeMethod = BridgeMethod> {
  id: number
  method: M
  params: BridgeParams<M>
}

/** Response sent from the app back to the MCP server */
export interface BridgeResponse {
  id: number
  result?: unknown
  error?: string
}

/**
 * Control messages to the MCP server holding the port:
 * - `takeover`: another MCP server instance (another Claude Code session) wants the port;
 * - `release`: the app's "Сброс сессии" button — let the session that sends the next command take it.
 * A released server takes the port back by itself on its next tool call.
 */
export interface BridgeControl {
  control: 'takeover' | 'release'
}

/** Sent by the MCP server to every client right after it connects: who holds the bridge. */
export interface BridgeHello {
  control: 'hello'
  pid: number
  cwd: string
  /** ISO time the MCP server process started. */
  startedAt: string
}
