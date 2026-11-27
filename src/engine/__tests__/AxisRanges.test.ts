import { expect, it } from 'vitest'
import { parseProgram } from '../GCodeParser'
import { axisRanges, lastProgramZ } from '../AxisRanges'

it('counts commanded targets and retains an explicit zero', () => {
  const p = parseProgram('T1 M6\nG0 X0\nG0 Z120\nG1 Z7.189 F500\nT2 M6\nG0 X50')
  const { rows, zSteps } = axisRanges(p.points, p.moves)
  expect(rows.map(r => [r.name, r.min.value, r.max.value])).toEqual([['X', 0, 50], ['Z', 7.189, 120]])
  expect(lastProgramZ(zSteps, p.toolChanges[0].beforeStep)).toBeNull()
  expect(lastProgramZ(zSteps, 0)).toBeNull()
  expect(lastProgramZ(zSteps, p.toolChanges[1].afterStep)).toBe(rows[1].min.step)
})

it('reports the programmed feed for each moving axis and keeps rapid speeds separate', () => {
  const p = parseProgram('G1 X-3 Y4 A10 F500\nG0 Z10')
  const { speeds } = axisRanges(p.points, p.moves)
  for (const [axis, rate] of [['X', 500], ['Y', 500], ['A', 500]] as const) {
    const speed = speeds.find(s => s.name === axis)!
    expect(speed.feed.G94!.value).toBeCloseTo(rate)
    expect(p.points[speed.feed.G94!.step].blockIndex).toBe(0)
    expect(speed.rapid).toBeUndefined()
  }
  const z = speeds.find(s => s.name === 'Z')!
  expect(z.rapid!.value).toBeCloseTo(10000)
  expect(z.feed).toEqual({})
})

it('includes motion within a circular move and ignores dwell time', () => {
  const p = parseProgram('G0 X10\nG4 F3\nG3 X-10 Y0 I-10 J0 F600')
  const { speeds } = axisRanges(p.points, p.moves)
  expect(speeds.find(s => s.name === 'Y')!.feed.G94!.value).toBe(600)
})
