import { describe, it, expect } from 'vitest'
import { KinematicChain } from '../KinematicChain'
import { buildAxisMapping, mapPointToAxes } from '../AxisMapping'
import { parseProgram } from '../GCodeParser'
import { applyKinematics } from '../Kinematics'
import { computeAutoWorkOffset } from '../PathKinematics'
import { computeCncCoordinates } from '../CncCoordinates'
import { PRESETS } from '../../presets/machinePresets'

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))
const TOOLS = { '1': { length: 100, radius: 5 } }

function setup(presetKey: string, gcode: string) {
  const config = clone(PRESETS[presetKey])
  const chain = new KinematicChain(config)
  const mapping = buildAxisMapping(config, chain, config.combinations[0].id)
  const g54 = computeAutoWorkOffset(config, mapping)
  const res = parseProgram(gcode, { setup: { workOffsets: { G54: g54 }, tools: TOOLS }, initialWorkOffset: 'G54' })
  applyKinematics(res.points, res.moves, config, mapping)
  const apply = (step: number) => {
    const pt = res.points[step]
    chain.setTool(pt.toolLen, pt.toolRadius)
    chain.setAxisValues(mapPointToAxes(pt, mapping), false)
  }
  const coords = (step: number, withProgram = true) => computeCncCoordinates({
    chain, axisMapping: mapping, toolPath: withProgram ? res.points : [], programMoves: withProgram ? res.moves : [],
    currentStep: step, defaultOffset: g54,
  })
  return { chain, mapping, g54, res, apply, coords, last: res.points.length - 1 }
}

describe('MCS / WCS as the control shows them', () => {
  it('4-axis: at a step WCS is the programmed point, not the point turned with A', () => {
    const { apply, coords, last, chain, res } = setup('4x', 'T1 M6\nG0 X5 Y0 Z50 A30\nG1 Z17 F100')
    apply(last)
    const c = coords(last)
    expect(c.wcs.X).toBeCloseTo(5, 9)
    expect(c.wcs.Y).toBeCloseTo(0, 9)
    expect(c.wcs.Z).toBeCloseTo(17, 9)
    expect(c.wcs.A).toBeCloseTo(30, 9)
    // MCS = machine axis values (work offset + tool length included)
    const pt = res.points[last]
    expect(c.mcs.X).toBeCloseTo(pt.mx, 9)
    expect(c.mcs.Z).toBeCloseTo(pt.mz, 9)
    expect(c.mcs.A).toBeCloseTo(pt.ma, 9)
    // Part keeps the old meaning: tip in the table frame, turned by A (|y| = 17·sin30)
    const part = chain.getRelativeMatrix().getTranslation()
    expect(c.part).toEqual(part)
    expect(Math.abs(c.part[1])).toBeGreaterThan(5)
  })

  it('after jogging, WCS = machine values back through work offset and tool length', () => {
    const { apply, coords, last, chain, g54 } = setup('4x', 'T1 M6\nG0 X5 Y0 Z50 A30\nG1 Z17 F100')
    apply(last)
    const before = coords(last)
    chain.setAxisValue('A', 45)
    chain.setAxisValue('X', before.mcs.X! + 10)
    const c = coords(last)
    expect(c.wcs.A).toBeCloseTo(45 - g54.a, 9)
    expect(c.wcs.X).toBeCloseTo(15, 9)
    expect(c.wcs.Z).toBeCloseTo(17, 9)
  })

  it('without a program: WCS = MCS − G54 − tool length (along Z)', () => {
    const { chain, coords, g54 } = setup('4x', 'G0 X0')
    chain.setTool(100, 5)
    chain.setAxisValues({ X: 20, Y: -3, Z: 150, A: 90 })
    const c = coords(0, false)
    expect(c.mcs).toEqual({ X: 20, Y: -3, Z: 150, A: 90 })
    expect(c.wcs.X).toBeCloseTo(20 - g54.x, 9)
    expect(c.wcs.Y).toBeCloseTo(-3 - g54.y, 9)
    expect(c.wcs.Z).toBeCloseTo(150 - g54.z - 100, 9)
    expect(c.wcs.A).toBeCloseTo(90 - g54.a, 9)
  })

  it('TRAORI: at a step WCS is the programmed tip point', () => {
    const { apply, coords, last } = setup('5x_ac', 'T1 M6\nTRAORI\nG1 X10 Y5 Z20 F500\nG1 A30 C45')
    apply(last)
    const c = coords(last)
    expect(c.wcs.X).toBeCloseTo(10, 6)
    expect(c.wcs.Y).toBeCloseTo(5, 6)
    expect(c.wcs.Z).toBeCloseTo(20, 6)
    expect(c.wcs.A).toBeCloseTo(30, 6)
    expect(c.wcs.C).toBeCloseTo(45, 6)
  })
})
