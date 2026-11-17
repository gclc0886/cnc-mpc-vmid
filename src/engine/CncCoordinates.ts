import type { KinematicChain } from './KinematicChain'
import type { AxisMapping } from './AxisMapping'
import { mapPointToAxes } from './AxisMapping'
import type { SimPoint } from './gcode/Interpolator'
import type { AxisOffsets, MoveTransform, Pos6, ProgramMove } from './gcode/types'
import { fromMachine, IDENTITY3, toolVector } from './gcode/MachineMapper'

/** Program letters in display order. */
const LETTERS = ['X', 'Y', 'Z', 'A', 'B', 'C'] as const
type Letter = typeof LETTERS[number]
const KEYS: Record<Letter, keyof Pos6> = { X: 'x', Y: 'y', Z: 'z', A: 'a', B: 'b', C: 'c' }

export interface CncCoordinatesInput {
  chain: KinematicChain
  axisMapping: AxisMapping | null
  toolPath: SimPoint[]
  programMoves: ProgramMove[]
  currentStep: number
  /** Work offset assumed when no program step gives one (the control's reset offset, G54). */
  defaultOffset: AxisOffsets
}

export interface CncCoordinates {
  /** Machine axis positions per programmed letter (Sinumerik MCS); only letters with a physical axis. */
  mcs: Partial<Record<Letter, number>>
  /** Workpiece coordinates per letter as the control shows them (Sinumerik WCS). */
  wcs: Partial<Record<Letter, number>>
  /** Tool tip in the part (table leaf) frame — turns with the rotary table; no work offset. */
  part: [number, number, number]
  /** Tool tip in machine space. */
  tipWorld: [number, number, number]
}

const EPS = 1e-6

function letterAxes(mapping: AxisMapping): Partial<Record<Letter, string>> {
  const out: Partial<Record<Letter, string>> = {}
  mapping.linear.forEach((n, i) => { if (n) out[LETTERS[i]] = n })
  mapping.rotary.forEach((n, i) => { if (n) out[LETTERS[3 + i]] = n })
  return out
}

function defaultTransform(offset: AxisOffsets, toolLength: number): MoveTransform {
  return {
    R: IDENTITY3, t: [0, 0, 0], rotShift: [0, 0, 0], offset,
    toolVec: toolVector(17, toolLength), toolLength, toolRadius: 0, toolKey: null,
  }
}

/**
 * MCS / WCS as a Sinumerik shows them, plus the tool tip on the part and in machine space.
 * At a playback step (axes exactly where that sample put them) WCS is the programmed point —
 * also under TRAORI / CYCLE800. After jogging, WCS = machine values back through the
 * move's frame, work offset and tool length (MachineMapper.fromMachine), i.e. no transformation.
 */
export function computeCncCoordinates(inp: CncCoordinatesInput): CncCoordinates {
  const { chain, axisMapping, toolPath, programMoves, currentStep, defaultOffset } = inp
  const part = chain.getRelativeMatrix().getTranslation()
  const tipWorld = chain.getToolTipPosition()
  if (!axisMapping) return { mcs: {}, wcs: {}, part, tipWorld }

  const axes = letterAxes(axisMapping)
  const pt = currentStep >= 0 && currentStep < toolPath.length ? toolPath[currentStep] : undefined

  const mcs: Partial<Record<Letter, number>> = {}
  const machine: Pos6 = pt
    ? { x: pt.mx, y: pt.my, z: pt.mz, a: pt.ma, b: pt.mb, c: pt.mc }
    : { x: 0, y: 0, z: 0, a: 0, b: 0, c: 0 }
  for (const L of LETTERS) {
    const name = axes[L]
    if (!name) continue
    const v = chain.getAxisValue(name)
    mcs[L] = v
    machine[KEYS[L]] = v
  }

  let onStep = false
  if (pt) {
    const expected = mapPointToAxes(pt, axisMapping)
    onStep = Object.entries(expected).every(([name, v]) => Math.abs(chain.getAxisValue(name) - v) < EPS)
  }

  const wcs: Partial<Record<Letter, number>> = {}
  if (pt && onStep) {
    for (const L of LETTERS) if (axes[L]) wcs[L] = pt[KEYS[L]]
  } else {
    const xf = (pt && programMoves[pt.moveIndex]?.xf) || defaultTransform(defaultOffset, chain.toolLength)
    const p = fromMachine(xf, machine)
    for (const L of LETTERS) if (axes[L]) wcs[L] = p[KEYS[L]]
  }
  return { mcs, wcs, part, tipWorld }
}

/** "X=1.000 Y=2.000 …" for the letters present. */
export function formatLetters(v: Partial<Record<Letter, number>>, digits = 3): string {
  return LETTERS.filter(L => v[L] !== undefined).map(L => `${L}=${v[L]!.toFixed(digits)}`).join(' ')
}
