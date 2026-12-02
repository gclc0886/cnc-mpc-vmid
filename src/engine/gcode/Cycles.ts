/**
 * Drilling / tapping / boring cycles expanded into simple moves along the tool axis.
 * Values are tool-axis coordinates (Z in G17) in program coordinates; the hole position
 * in the plane is wherever the tool is when the cycle runs.
 *
 * Sinumerik 840D parameter order (checked against SolidCAM output, see the
 * solidcam-postprocessor skill):
 *   CYCLE81(RTP, RFP, SDIS, DP, DPR)
 *   CYCLE82(RTP, RFP, SDIS, DP, DPR, DTB)
 *   CYCLE83(RTP, RFP, SDIS, DP, DPR, FDEP, FDPR, DAM, DTB, DTS, FRF, VARI, _AXN, _MDEP, _VRT, _DTD, _DIS1)
 *   CYCLE84(RTP, RFP, SDIS, DP, DPR, DTB, SDAC, MPIT, PIT, POSS, SST, SST1, …)
 *   CYCLE840(RTP, RFP, SDIS, DP, DPR, DTB, SDR, SDAC, ENC, MPIT, PIT, …)
 *   CYCLE85(RTP, RFP, SDIS, DP, DPR, DTB, FFR, RFF)
 *   CYCLE86(RTP, RFP, SDIS, DP, DPR, DTB, SDIR, RPA, RPO, RPAP, POSS)
 *   CYCLE87/88(RTP, RFP, SDIS, DP, DPR[, DTB], SDIR) · CYCLE89(RTP, RFP, SDIS, DP, DPR, DTB)
 *
 * Milling (moves in the working plane too, `kind: 'plane'`):
 *   LONGHOLE(RTP, RFP, SDIS, DP, DPR, NUM, LENG, CPA, CPO, RAD, STA1, INDA, FFD, FFP1, MID, …)
 *   — elongated holes (slot width = tool diameter) radial on a circle around (CPA, CPO).
 */

export type CycleStep =
  | { kind: 'rapid'; w: number }
  | { kind: 'linear'; w: number; feed: number }
  | { kind: 'dwell'; seconds: number }
  /** Move in the working plane (abscissa u, ordinate v), tool-axis coordinate unchanged. */
  | { kind: 'plane'; rapid: boolean; u: number; v: number; feed?: number }

export interface CycleIssue { severity: 'error' | 'warning' | 'info'; message: string }

export interface CycleContext {
  /** Current feed (mm/min) and spindle speed (rpm). */
  feed: number
  spindle: number
  /** Current tool-axis coordinate. */
  w: number
  /** Active tool radius (milling cycles), 0 = unknown. */
  toolRadius?: number
}

export interface CycleResult { steps: CycleStep[]; issues: CycleIssue[] }

/** Metric coarse thread pitches (MPIT = nominal size). */
const METRIC_PITCH: Record<number, number> = {
  3: 0.5, 4: 0.7, 5: 0.8, 6: 1, 8: 1.25, 10: 1.5, 12: 1.75, 14: 2, 16: 2, 18: 2.5, 20: 2.5, 22: 2.5,
  24: 3, 27: 3, 30: 3.5, 33: 3.5, 36: 4, 39: 4, 42: 4.5, 45: 4.5, 48: 5,
}

export const SINUMERIK_CYCLES = new Set(['CYCLE81', 'CYCLE82', 'CYCLE83', 'CYCLE84', 'CYCLE840', 'CYCLE85', 'CYCLE86', 'CYCLE87', 'CYCLE88', 'CYCLE89', 'LONGHOLE'])

/** Plan of one hole: approach, infeed (with optional pecking), dwell, way out. */
interface DrillPlan {
  /** Rapid to this level first (reference plane + safety distance / Fanuc R plane). */
  approach: number
  depth: number
  feedIn: number
  peck?: {
    /** Absolute first depth. */
    first: number
    /** First infeed (from the reference plane), seed for `next`. */
    firstInfeed: number
    /** Next infeed from the previous one. */
    next: (prevInfeed: number) => number
    mode: 'removal' | 'break'
    /** Chip breaking: rapid back by this amount. Chip removal: rapid back down to this far above the last depth. */
    back: number
    /** Chip removal: rapid up to this level after each infeed. */
    clear: number
    /** Feed factor for the first infeed. */
    firstFactor: number
    dwellAtDepth: number
    dwellAtTop: number
  }
  dwellBottom: number
  /** Way out from the bottom. */
  out: { kind: 'rapid' } | { kind: 'feed'; feed: number; to: number }
  /** Final rapid level. */
  retract: number
}

export function planSteps(p: DrillPlan): CycleStep[] {
  const s: CycleStep[] = [{ kind: 'rapid', w: p.approach }]
  if (p.peck && p.peck.first > p.depth) {
    const pk = p.peck
    let target = pk.first
    let infeed = pk.firstInfeed
    s.push({ kind: 'linear', w: target, feed: p.feedIn * pk.firstFactor })
    for (let guard = 0; target > p.depth + 1e-9 && guard < 10000; guard++) {
      const reached = target
      if (pk.mode === 'removal') {
        if (pk.dwellAtDepth > 0) s.push({ kind: 'dwell', seconds: pk.dwellAtDepth })
        s.push({ kind: 'rapid', w: pk.clear })
        if (pk.dwellAtTop > 0) s.push({ kind: 'dwell', seconds: pk.dwellAtTop })
        s.push({ kind: 'rapid', w: reached + pk.back })
      } else {
        s.push({ kind: 'rapid', w: reached + pk.back })
      }
      infeed = Math.max(pk.next(infeed), 1e-3)
      target = Math.max(p.depth, reached - infeed)
      s.push({ kind: 'linear', w: target, feed: p.feedIn })
    }
  } else {
    s.push({ kind: 'linear', w: p.depth, feed: p.feedIn })
  }
  if (p.dwellBottom > 0) s.push({ kind: 'dwell', seconds: p.dwellBottom })
  if (p.out.kind === 'feed') s.push({ kind: 'linear', w: p.out.to, feed: p.out.feed })
  s.push({ kind: 'rapid', w: p.retract })
  return s
}

/** Dwell: seconds, or (negative) spindle revolutions. */
function dwellSeconds(v: number | undefined, spindle: number): number {
  if (!v) return 0
  if (v > 0) return v
  return spindle > 0 ? (-v / spindle) * 60 : 0
}

/** Chip-removal anticipation distance used when the cycle doesn't give one (approximation of the 840D rule). */
function autoAnticipation(depthFromRfp: number): number {
  return depthFromRfp <= 30 ? 0.6 : Math.min(7, depthFromRfp / 50)
}

/**
 * Expand a Sinumerik CYCLE8x call. `a` are the evaluated arguments (undefined = empty).
 * Returns null for an unknown name.
 */
export function expandSinumerikCycle(name: string, a: (number | undefined)[], ctx: CycleContext): CycleResult | null {
  if (!SINUMERIK_CYCLES.has(name)) return null
  const issues: CycleIssue[] = []
  const rtp = a[0]
  const rfp = a[1] ?? 0
  const sdis = Math.abs(a[2] ?? 0)
  const dpr = a[4]
  const depth = dpr ? rfp - Math.abs(dpr) : a[3]
  if (rtp === undefined) {
    issues.push({ severity: 'error', message: `${name}: retraction plane RTP (1st parameter) is missing` })
    return { steps: [], issues }
  }
  if (depth === undefined) {
    issues.push({ severity: 'error', message: `${name}: final depth DP/DPR (4th/5th parameter) is missing` })
    return { steps: [], issues }
  }
  if (depth >= rfp) {
    issues.push({
      severity: 'error',
      message: `${name}: final depth ${fmt(depth)} is not below the reference plane RFP ${fmt(rfp)} — check the parameter order (840D: RTP, RFP, SDIS, DP, DPR, …)`,
    })
    return { steps: [], issues }
  }
  const safety = rfp + sdis
  if (rtp < safety - 1e-9) {
    issues.push({ severity: 'warning', message: `${name}: retraction plane RTP ${fmt(rtp)} is below the safety plane RFP+SDIS ${fmt(safety)}` })
  }
  const F = ctx.feed > 0 ? ctx.feed : 100
  const base = { approach: safety, depth, feedIn: F, retract: rtp }

  switch (name) {
    case 'CYCLE81':
      return { steps: planSteps({ ...base, dwellBottom: 0, out: { kind: 'rapid' } }), issues }
    case 'CYCLE82':
      return { steps: planSteps({ ...base, dwellBottom: dwellSeconds(a[5], ctx.spindle), out: { kind: 'rapid' } }), issues }
    case 'CYCLE83': {
      const fdep = a[5], fdpr = a[6], dam = a[7] ?? 0
      const dtb = dwellSeconds(a[8], ctx.spindle)
      const dts = dwellSeconds(a[9], ctx.spindle)
      const frf = a[10] && a[10] > 0 && a[10] <= 1 ? a[10] : 1
      const vari = a[11] ?? 0
      const mdep = a[13]
      const vrt = a[14]
      const dis1 = a[16]
      let first = fdpr ? rfp - Math.abs(fdpr) : fdep !== undefined ? fdep : depth
      if (first < depth) first = depth
      const minInfeed = mdep && mdep > 0 ? mdep : dam > 0 ? dam : 0
      const next = (prev: number) => {
        const n = dam > 0 ? prev - dam : dam < 0 ? prev * (1 + dam / 100) : prev
        return Math.max(n, minInfeed, 1e-3)
      }
      const removal = vari === 1
      const antic = dis1 && dis1 > 0 ? dis1 : autoAnticipation(rfp - depth)
      if (!removal && vari !== 0) issues.push({ severity: 'warning', message: `CYCLE83: VARI=${vari} is not 0 (chip breaking) or 1 (chip removal) — chip breaking used` })
      return {
        steps: planSteps({
          ...base,
          peck: {
            first, firstInfeed: rfp - first, next, mode: removal ? 'removal' : 'break',
            back: removal ? antic : (vrt && vrt > 0 ? vrt : 1),
            clear: safety, firstFactor: frf, dwellAtDepth: dtb, dwellAtTop: removal ? dts : 0,
          },
          dwellBottom: dtb, out: { kind: 'rapid' },
        }),
        issues,
      }
    }
    case 'CYCLE84':
    case 'CYCLE840': {
      const dtb = dwellSeconds(a[5], ctx.spindle)
      const mpit = name === 'CYCLE84' ? a[7] : a[9]
      const pit = name === 'CYCLE84' ? a[8] : a[10]
      let pitch = pit ? Math.abs(pit) : mpit ? METRIC_PITCH[Math.abs(Math.round(mpit))] : undefined
      if (mpit && !pit && pitch === undefined) issues.push({ severity: 'warning', message: `${name}: MPIT=${mpit} is not a metric coarse thread size` })
      let down = F, up = F
      if (pitch && name === 'CYCLE84') {
        const sst = a[10] || ctx.spindle
        const sst1 = a[11] || sst
        if (!sst) issues.push({ severity: 'warning', message: 'CYCLE84: no tapping speed (SST) and no spindle speed S — feed F used' })
        else { down = sst * pitch; up = sst1 * pitch }
      } else if (pitch && ctx.spindle > 0) {
        down = up = ctx.spindle * pitch
      }
      if (!pitch) pitch = undefined
      return {
        steps: planSteps({ ...base, feedIn: down, dwellBottom: dtb, out: { kind: 'feed', feed: up, to: safety } }),
        issues,
      }
    }
    case 'CYCLE85':
      return {
        steps: planSteps({
          ...base, feedIn: a[6] || F, dwellBottom: dwellSeconds(a[5], ctx.spindle),
          out: { kind: 'feed', feed: a[7] || F, to: safety },
        }),
        issues,
      }
    case 'CYCLE86':
      issues.push({ severity: 'info', message: 'CYCLE86: oriented spindle stop and lift-off are not simulated — the tool retracts straight up' })
      return { steps: planSteps({ ...base, dwellBottom: dwellSeconds(a[5], ctx.spindle), out: { kind: 'rapid' } }), issues }
    case 'CYCLE87':
    case 'CYCLE88':
      issues.push({ severity: 'info', message: `${name}: spindle stop / M0 at the bottom is not simulated — the tool retracts straight up` })
      return { steps: planSteps({ ...base, dwellBottom: name === 'CYCLE88' ? dwellSeconds(a[5], ctx.spindle) : 0, out: { kind: 'rapid' } }), issues }
    case 'CYCLE89':
      return {
        steps: planSteps({ ...base, dwellBottom: dwellSeconds(a[5], ctx.spindle), out: { kind: 'feed', feed: F, to: safety } }),
        issues,
      }
    case 'LONGHOLE':
      return longHole(a, { rtp, rfp, safety, depth, F }, ctx, issues)
  }
  return null
}

/**
 * LONGHOLE (840D classic order). Assumptions, until checked on a real control:
 * - each slot lies radially at angle STA1 + k·INDA (INDA = 0 → 360°/NUM), from radius RAD
 *   to RAD + LENG (outer contour; the tool centre runs from RAD + r to RAD + LENG − r);
 * - the depth RFP → DP is split into equal infeeds of at most MID (MID = 0 → one infeed);
 *   each infeed with FFD at the end the tool stands at, then FFP1 to the other end (reciprocating);
 * - between slots: G0 to RTP, G0 above the next slot, G0 to RFP + SDIS.
 * Parameters after MID (Operate: _CLP, modes …) are not interpreted.
 */
function longHole(
  a: (number | undefined)[],
  p: { rtp: number; rfp: number; safety: number; depth: number; F: number },
  ctx: CycleContext, issues: CycleIssue[],
): CycleResult {
  const num = Math.round(a[5] ?? 0)
  const leng = Math.abs(a[6] ?? 0)
  const cpa = a[7] ?? 0, cpo = a[8] ?? 0
  const rad = Math.abs(a[9] ?? 0)
  const sta1 = a[10] ?? 0
  const inda = a[11] || (num > 0 ? 360 / num : 0)
  const ffd = a[12] || p.F
  const ffp1 = a[13] || p.F
  const mid = Math.abs(a[14] ?? 0)
  const r = ctx.toolRadius ?? 0
  if (num < 1) {
    issues.push({ severity: 'error', message: 'LONGHOLE: NUM (6th parameter) must be at least 1' })
    return { steps: [], issues }
  }
  if (!leng) {
    issues.push({ severity: 'error', message: 'LONGHOLE: slot length LENG (7th parameter) is missing or zero' })
    return { steps: [], issues }
  }
  if (leng < 2 * r - 1e-9) {
    issues.push({ severity: 'error', message: `LONGHOLE: slot length LENG ${fmt(leng)} is shorter than the tool diameter ${fmt(2 * r)}` })
    return { steps: [], issues }
  }
  if (r <= 0) issues.push({ severity: 'info', message: 'LONGHOLE: tool radius unknown (Setup → tool table) — the tool centre runs the full length LENG' })
  if (a.slice(15).some(v => v !== undefined)) {
    issues.push({ severity: 'info', message: `LONGHOLE: parameters after MID (${a.slice(15).map(v => v ?? '').join(', ')}) are not interpreted` })
  }
  issues.push({ severity: 'info', message: 'LONGHOLE: slot from RAD to RAD+LENG, reciprocating infeed at the slot ends — simulated by the 840D description, not checked on a control' })

  const total = p.rfp - p.depth
  const n = mid > 0 ? Math.max(1, Math.ceil(total / mid - 1e-9)) : 1
  const dz = total / n
  // FFD / FFP1 below 1 mm/min are not a real feed: SolidCAM posts write the plunge feed per
  // revolution here. With the spindle on, read such a value as mm/rev × S and say so.
  const feedOf = (name: string, f: number, len: number): number => {
    if (!(f > 0 && f < 1)) return f
    const asMin = `as ${fmt(f)} mm/min one move of ${fmt(len)} mm would take ${fmtTime((len / f) * 60)}`
    if (ctx.spindle > 0) {
      const mmMin = f * ctx.spindle
      issues.push({ severity: 'warning', message: `LONGHOLE: ${name}=${fmt(f)} is below 1 mm/min — simulated as mm/rev × S${fmt(ctx.spindle)} = ${fmt(mmMin)} mm/min (${asMin}); check what the control reads` })
      return mmMin
    }
    issues.push({ severity: 'warning', message: `LONGHOLE: ${name}=${fmt(f)} is below 1 mm/min and the spindle is off — simulated as mm/min, ${asMin}` })
    return f
  }
  const feedIn = feedOf('FFD', ffd, dz)
  const feedPlane = feedOf('FFP1', ffp1, Math.max(leng - 2 * r, 0))
  const D = Math.PI / 180
  const steps: CycleStep[] = []
  if (ctx.w < p.rtp) steps.push({ kind: 'rapid', w: p.rtp })
  for (let k = 0; k < num; k++) {
    const ang = (sta1 + k * inda) * D
    const c = Math.cos(ang), s = Math.sin(ang)
    const r0 = rad + r, r1 = rad + leng - r
    const ends: [number, number][] = [[cpa + r0 * c, cpo + r0 * s], [cpa + r1 * c, cpo + r1 * s]]
    if (k > 0) steps.push({ kind: 'rapid', w: p.rtp })
    steps.push({ kind: 'plane', rapid: true, u: ends[0][0], v: ends[0][1] })
    steps.push({ kind: 'rapid', w: p.safety })
    let at = 0
    for (let i = 1; i <= n; i++) {
      steps.push({ kind: 'linear', w: i === n ? p.depth : p.rfp - i * dz, feed: feedIn })
      at = 1 - at
      steps.push({ kind: 'plane', rapid: false, u: ends[at][0], v: ends[at][1], feed: feedPlane })
    }
  }
  steps.push({ kind: 'rapid', w: p.rtp })
  return { steps, issues }
}

// ─── Hole patterns ───────────────────────────────────────────────────────────

/**
 * HOLES1(SPCA, SPCO, STA1, FDIS, DBH, NUM): row of holes from reference point (SPCA, SPCO),
 * angle STA1 to the abscissa, first hole at FDIS, spacing DBH.
 * HOLES2(CPA, CPO, RAD, STA1, INDA, NUM): circle around (CPA, CPO), radius RAD, start angle
 * STA1, increment INDA (0 → evenly spaced over 360°).
 * Returns (abscissa, ordinate) pairs in the working plane.
 */
export function holePattern(name: string, a: (number | undefined)[]): { points: [number, number][]; issues: CycleIssue[] } {
  const issues: CycleIssue[] = []
  const v = (i: number) => a[i] ?? 0
  const num = Math.round(v(5))
  if (num < 1) {
    issues.push({ severity: 'error', message: `${name}: NUM (6th parameter) must be at least 1` })
    return { points: [], issues }
  }
  const pts: [number, number][] = []
  const D = Math.PI / 180
  if (name === 'HOLES1') {
    const ang = v(2) * D
    for (let k = 0; k < num; k++) {
      const d = v(3) + k * v(4)
      pts.push([v(0) + d * Math.cos(ang), v(1) + d * Math.sin(ang)])
    }
  } else {
    const inda = v(4) || 360 / num
    for (let k = 0; k < num; k++) {
      const ang = (v(3) + k * inda) * D
      pts.push([v(0) + v(2) * Math.cos(ang), v(1) + v(2) * Math.sin(ang)])
    }
  }
  return { points: pts, issues }
}

// ─── Fanuc canned cycles ─────────────────────────────────────────────────────

export interface FanucCycleArgs {
  code: number
  /** R plane and final depth (absolute tool-axis coordinates). */
  r: number
  z: number
  /** Initial level (G98 return). */
  initial: number
  returnToR: boolean
  q?: number
  /** P dwell in milliseconds. */
  p?: number
  feed: number
  spindle: number
}

export function expandFanucCycle(c: FanucCycleArgs): CycleResult {
  const issues: CycleIssue[] = []
  if (c.z >= c.r) {
    issues.push({ severity: 'error', message: `G${c.code}: depth Z ${fmt(c.z)} is not below the R plane ${fmt(c.r)}` })
    return { steps: [], issues }
  }
  const back = c.returnToR ? c.r : c.initial
  const base = { approach: c.r, depth: c.z, feedIn: c.feed > 0 ? c.feed : 100, retract: back }
  const dwell = c.p ? c.p / 1000 : 0
  switch (c.code) {
    case 81: return { steps: planSteps({ ...base, dwellBottom: 0, out: { kind: 'rapid' } }), issues }
    case 82: return { steps: planSteps({ ...base, dwellBottom: dwell, out: { kind: 'rapid' } }), issues }
    case 73:
    case 83: {
      const q = Math.abs(c.q ?? 0)
      if (!q) issues.push({ severity: 'warning', message: `G${c.code} without Q (peck depth) — drilled in one pass` })
      return {
        steps: planSteps({
          ...base,
          peck: q ? {
            first: Math.max(c.z, c.r - q), firstInfeed: q, next: () => q, mode: c.code === 83 ? 'removal' : 'break',
            back: 1, clear: c.r, firstFactor: 1, dwellAtDepth: 0, dwellAtTop: 0,
          } : undefined,
          dwellBottom: 0, out: { kind: 'rapid' },
        }),
        issues,
      }
    }
    case 84: return { steps: planSteps({ ...base, dwellBottom: dwell, out: { kind: 'feed', feed: base.feedIn, to: c.r } }), issues }
    case 85: return { steps: planSteps({ ...base, dwellBottom: 0, out: { kind: 'feed', feed: base.feedIn, to: c.r } }), issues }
    case 86: return { steps: planSteps({ ...base, dwellBottom: 0, out: { kind: 'rapid' } }), issues }
    case 89: return { steps: planSteps({ ...base, dwellBottom: dwell, out: { kind: 'feed', feed: base.feedIn, to: c.r } }), issues }
  }
  issues.push({ severity: 'warning', message: `G${c.code} canned cycle is not supported — ignored` })
  return { steps: [], issues }
}

function fmtTime(sec: number): string {
  return sec >= 60 ? `${fmt(sec / 60)} min` : `${fmt(sec)} s`
}

function fmt(v: number): string {
  return String(Math.round(v * 1000) / 1000)
}
