import type { ProgramMove, SimPoint } from './GCodeParser'

export interface Extreme { value: number; step: number }
interface AxisRange { name: string; unit: string; min: Extreme; max: Extreme }

interface AxisSpeed { name: string; unit: string; feed: Partial<Record<ProgramMove['feedMode'], Extreme>>; rapid?: Extreme }

const axes = ['x', 'y', 'z', 'a', 'b', 'c'] as const

/** Endpoints of programmed axis moves, excluding assumed starts and interpolated travel. */
export function axisRanges(points: SimPoint[], moves: ProgramMove[]) {
  const rows = new Map<string, AxisRange>()
  const speeds = new Map<string, AxisSpeed>()
  const zSteps: number[] = []
  for (let step = 0; step < points.length; step++) {
    const p = points[step]
    const move = moves[p.moveIndex]
    if (!move || move.kind === 'dwell') continue
    const previous = points[step - 1]
    const dt = p.t - (previous?.t ?? 0)
    const start = previous?.moveIndex === p.moveIndex ? previous : move.start
    {
      for (const key of axes) {
        const delta = Math.abs(p[key] - start[key])
        if (delta === 0) continue
        const isFeed = move.kind === 'linear' || move.kind === 'arc'
        if (p.rapid ? dt <= 0 : !isFeed || move.feed <= 0) continue
        const name = key.toUpperCase()
        let speed = speeds.get(name)
        if (!speed) {
          speed = { name, feed: {}, unit: 'ABC'.includes(name) ? '°/min' : 'mm/min' }
          speeds.set(name, speed)
        }
        if (p.rapid) {
          const value = delta / dt * 60
          if (!speed.rapid || value > speed.rapid.value) speed.rapid = { value, step }
        } else {
          const peak = speed.feed[move.feedMode]
          if (!peak || move.feed > peak.value) speed.feed[move.feedMode] = { value: move.feed, step }
        }
      }
    }
    if (p.frac !== 1) continue
    for (const key of axes) {
      const name = key.toUpperCase()
      if (!move.programmed.includes(name)) continue
      if (key === 'z') zSteps.push(step)
      const value = move.end[key]
      const row = rows.get(name)
      if (!row) rows.set(name, { name, unit: 'ABC'.includes(name) ? '°' : 'mm', min: { value, step }, max: { value, step } })
      else if (value < row.min.value) row.min = { value, step }
      else if (value > row.max.value) row.max = { value, step }
    }
  }
  return {
    rows: axes.flatMap(k => rows.get(k.toUpperCase()) ?? []),
    speeds: axes.flatMap(k => speeds.get(k.toUpperCase()) ?? []),
    zSteps,
  }
}

/** Last commanded Z at or before a tool-change boundary. */
export function lastProgramZ(steps: number[], boundary: number | null): number | null {
  if (boundary === null) return null
  let lo = 0, hi = steps.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (steps[mid] <= boundary) lo = mid + 1
    else hi = mid
  }
  return lo ? steps[lo - 1] : null
}
