/**
 * Facade over the G-code pipeline in ./gcode:
 *   text → Lexer → Interpreter (modal state) → ProgramMove[] → Interpolator → SimPoint[]
 */
import { interpret } from './gcode/Interpreter'
import type { AxisLetter, InterpretOptions, ToolChange } from './gcode/Interpreter'
import { interpolate } from './gcode/Interpolator'
import type { InterpolateOptions, SimPoint } from './gcode/Interpolator'
import type { Diagnostic, Dialect, ProgramMove } from './gcode/types'

export type { SimPoint } from './gcode/Interpolator'
export type { Diagnostic, Dialect, ProgramMove, MachineSetup, AxisOffsets, ToolEntry } from './gcode/types'
export type { AxisLetter } from './gcode/Interpreter'

/** One non-empty source line. `SimPoint.blockIndex` indexes this array. */
export interface GCodeBlock {
  /** 1-based source line number. */
  line: number
  raw: string
}

export interface ToolChangeSteps extends ToolChange {
  beforeStep: number | null
  afterStep: number | null
  nextZStep: number | null
}

export interface ParseResult {
  toolChanges: ToolChangeSteps[]
  blocks: GCodeBlock[]
  moves: ProgramMove[]
  points: SimPoint[]
  diagnostics: Diagnostic[]
  /** Program time in seconds. */
  duration: number
  /** Programmed axis letters → first line using them. */
  usedAxes: Partial<Record<AxisLetter, number>>
  /** Controller dialect used (auto-detected unless given). */
  dialect: Dialect
  /** Tool-table keys the program uses (T values / Fanuc H numbers). */
  toolsUsed: string[]
  /** Work offsets the program selects. */
  workOffsetsUsed: string[]
}

export type ParseOptions = InterpretOptions & Omit<InterpolateOptions, 'dialect'>

/** Locate endpoints once. The store can then read either program Z or the final
 * machine Z after kinematics from the very same sample as playback. */
function locateToolChanges(events: ToolChange[], moves: ProgramMove[], points: SimPoint[]): ToolChangeSteps[] {
  let step = 0
  return events.map((event, index) => {
    while (step < points.length && points[step].blockIndex < event.blockIndex) step++
    const beforeStep = step > 0 ? step - 1 : null
    while (step < points.length && points[step].blockIndex === event.blockIndex) step++
    const afterStep = step > 0 ? step - 1 : null

    const nextChange = events[index + 1]?.blockIndex ?? Infinity
    let nextZStep: number | null = null
    for (let i = step; i < points.length && points[i].blockIndex < nextChange; i++) {
      const p = points[i]
      if (p.frac === 1 && moves[p.moveIndex].programmed.includes('Z')) {
        nextZStep = i
        break
      }
    }
    return { ...event, beforeStep, afterStep, nextZStep }
  })
}

export function parseProgram(text: string, options: ParseOptions = {}): ParseResult {
  const r = interpret(text, options)
  const { points, duration, coarsened } = interpolate(r.moves, { ...options, dialect: r.dialect })
  const diagnostics = [...r.diagnostics]
  if (coarsened > 1) {
    diagnostics.push({
      line: 0, severity: 'info',
      message: `Long program: interpolation step coarsened ×${coarsened.toFixed(1)} to stay under the sample limit`,
    })
  }
  return {
    blocks: r.blocks.map(b => ({ line: b.line, raw: b.raw })),
    moves: r.moves,
    toolChanges: locateToolChanges(r.toolChanges, r.moves, points),
    points,
    diagnostics,
    duration,
    usedAxes: r.usedAxes,
    dialect: r.dialect,
    toolsUsed: r.toolsUsed,
    workOffsetsUsed: r.workOffsetsUsed,
  }
}
