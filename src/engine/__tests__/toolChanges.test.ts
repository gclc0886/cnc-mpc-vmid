import { describe, expect, it } from 'vitest'
import { parseProgram } from '../GCodeParser'
import { useMachineStore } from '../../store/useMachineStore'

describe('Z at tool changes', () => {
  it('records separate M6 and combined moves, with named tools and preselection', () => {
    const { points, toolChanges } = parseProgram([
      'G0 Z80', 'T1', 'M6', 'G0 X2', 'G0 Z12', 'T="DRILL"', 'G0 Z90',
      'M6 G0 Z45', 'G0 X3', 'G1 Z-6 F100', 'M30', 'M6',
    ].join('\n'))
    expect(toolChanges.map(c => [c.line, c.from, c.to])).toEqual([[3, null, '1'], [8, '1', 'DRILL']])
    const z = (i: number | null) => i === null ? null : points[i].z
    expect(toolChanges.map(c => [z(c.beforeStep), z(c.afterStep), z(c.nextZStep)]))
      .toEqual([[80, 80, 12], [90, 45, -6]])
  })

  it('keeps changes without motion, stops at the next change and ignores comments and unreachable tool selections', () => {
    const { toolChanges } = parseProgram('; M6\nT1\nT1\nT2\nM30\nT3')
    expect(toolChanges.map(c => [c.line, c.command, c.from, c.to, c.beforeStep, c.afterStep, c.nextZStep]))
      .toEqual([[2, 'T', null, '1', null, null, null], [4, 'T', '1', '2', null, null, null]])
    const p = parseProgram('T1 M6\nG0 X5\nT2 M6\nG0 Z20\nM6')
    expect(p.moves.map(m => m.xf.toolKey)).toEqual(['1', '2'])
    expect(p.toolChanges.map(c => c.nextZStep === null ? null : p.points[c.nextZStep].z)).toEqual([null, 20, null])
  })

  it('records the mounted tool when the same M6 block preselects the next tool', () => {
    const source = 'T1\nM6 T2\nG0 Z20\nM6\nG0 Z10'
    const r = parseProgram(source, { setup: { workOffsets: {}, tools: {
      '1': { length: 10, radius: 1 }, '2': { length: 20, radius: 2 },
    } } })
    expect(r.moves.map(m => m.xf.toolKey)).toEqual(['1', '2'])
    expect(r.toolChanges.map(c => [c.line, c.from, c.to])).toEqual([[2, null, '1'], [4, '1', '2']])
    expect(r.points.filter(p => p.frac === 1).map(p => p.mz)).toEqual([30, 30])
  })

  it('reads machine Z from the executed trajectory and refreshes when the setup changes', () => {
    const s = useMachineStore.getState
    s().loadPreset('3x')
    s().setWorkOffset('G54', { ...s().workOffsets.G54, z: -100 })
    s().setTool('2', { length: 30, radius: 4 })
    s().setGcode('G0 Z60\nT2 M6\nG0 X5\nG0 Z20')
    s().parseGcode()
    const heights = () => {
      const c = s().toolChanges[0]
      return [c.beforeStep, c.afterStep, c.nextZStep].map(i => s().toolPath[i!].mz)
    }
    expect(heights()).toEqual([-40, -40, -50])
    s().setTool('2', { length: 10, radius: 4 })
    expect(heights()).toEqual([-40, -40, -70])
    s().setTool('2', null)
  })
})
