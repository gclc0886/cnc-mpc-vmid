import { lexProgram, detectDialect } from './Lexer'
import { expandSinumerikCycle, expandFanucCycle, holePattern, SINUMERIK_CYCLES } from './Cycles'
import type { CycleStep, CycleIssue } from './Cycles'
import { evaluate, ExpressionError } from './Expression'
import {
  IDENTITY3, ZERO_OFFSETS, apply3, fromMachine, mul3, rotInPlane, rotRPY, rotX, rotY, rotZ, toMachine, toolVector,
} from './MachineMapper'
import type {
  AxisOffsets, Diagnostic, Dialect, FeedMode, LexedBlock, MachineSetup, MoveTransform, Plane, Pos6, PosMode,
  ProgramMove, Severity, Word,
} from './types'

/**
 * Executes lexed blocks with Sinumerik modal semantics and produces programmed
 * moves in program (workpiece) coordinates. Work offsets, tool length and
 * kinematic transformations are applied later (MachineMapper, phases 1b/1c).
 */

export type AxisLetter = 'X' | 'Y' | 'Z' | 'A' | 'B' | 'C'
const LINEAR: AxisLetter[] = ['X', 'Y', 'Z']
const ROTARY: AxisLetter[] = ['A', 'B', 'C']
const AXES: AxisLetter[] = [...LINEAR, ...ROTARY]
const KEY: Record<AxisLetter, keyof Pos6> = { X: 'x', Y: 'y', Z: 'z', A: 'a', B: 'b', C: 'c' }

export interface InterpretOptions {
  /** Controller dialect; 'auto' (default) guesses from the program text. */
  dialect?: Dialect | 'auto'
  /** Position before the first block (default all zero). */
  start?: Partial<Pos6>
  /** Initial motion mode (default G0). */
  initialMotion?: 0 | 1
  /** Work offsets and tool table. Without it, offsets and tool lengths are zero. */
  setup?: MachineSetup
  /** Settable work offset active before the program selects one (default 'G500' = none). */
  initialWorkOffset?: string
  /**
   * Teaching/compare mode: run the program as if TRAORI and CYCLE800 were absent
   * (axes take the programmed values directly).
   */
  ignoreKinematics?: boolean
}

/** An executed tool-change block, including changes with no motion of their own. */
export interface ToolChange {
  blockIndex: number
  line: number
  command: 'T' | 'M6'
  from: string | null
  to: string | null
  startZ: number
}

export interface InterpretResult {
  toolChanges: ToolChange[]
  blocks: LexedBlock[]
  moves: ProgramMove[]
  diagnostics: Diagnostic[]
  /** Programmed axis letters → first source line using them. */
  usedAxes: Partial<Record<AxisLetter, number>>
  /** Program end (M2/M30) was reached. */
  ended: boolean
  /** Dialect actually used (resolved when 'auto'). */
  dialect: Dialect
  /** Tool-table keys the program selects (T values, Fanuc H numbers), in order of first use. */
  toolsUsed: string[]
  /** Work offsets the program selects (G54…), in order of first use. */
  workOffsetsUsed: string[]
}

/** Sinumerik G-codes accepted without any effect on the simulated path. */
const IGNORED_G = new Set([
  9, 60, 64, 601, 602, 603, 641, 642, 643, 644, 645, // exact stop / continuous path
  25, 26, 96, 97, 961, 971, // spindle limits, constant cutting speed
  40, 450, 451, // compensation off, corner behaviour
  140, 141, 142, 143, 147, 148, 247, 248, 340, 341, 347, 348, // approach/retract
  500, 507, 931, 942, 952, 962, 972, 973,
])

/** Fanuc G-codes accepted without effect: cancels, return-point modes, polar/scaling off, etc. */
const IGNORED_G_FANUC = new Set([40, 49, 80, 98, 99, 15, 50, 67, 69, 64, 61, 8, 5.1])

/** Fanuc codes recognised but not simulated yet. */
const LATER_G_FANUC: Record<number, string> = {
}

/** Fanuc canned cycles handled by Cycles.expandFanucCycle (group 09). */
const FANUC_CYCLES = new Set([73, 81, 82, 83, 84, 85, 86, 89])

/** Keywords accepted silently (motion smoothing, look-ahead, etc.). */
const IGNORED_KEYWORDS = new Set([
  'SOFT', 'BRISK', 'DRIVE', 'FFWON', 'FFWOF', 'CFC', 'CFTCP', 'CFIN', 'COMPCAD', 'COMPCURV', 'COMPOF', 'COMPON',
  'STOPRE', 'FNORM', 'FLIN', 'FCUB', 'UPATH', 'SPATH', 'ORIWKS', 'ORIMKS', 'ORIAXES', 'ORIVECT', 'ORIEULER', 'ORIRPY',
  'CUT2D', 'CUT2DF', 'CUT3DC', 'CUT3DF', 'NORM', 'KONT', 'DISKUL', 'G_GROUP',
  'TRAFOOF', 'DIAMCYCOF', 'SPOS', 'SPOSA',
])

/** Frame statements: their axis words are frame parameters, not motion. */
const FRAME_KEYWORDS = new Set(['TRANS', 'ATRANS', 'ROT', 'AROT', 'SCALE', 'ASCALE', 'MIRROR', 'AMIRROR'])

/** Program-flow / declaration keywords: the block is not executed as motion until phase 1e. */
const FLOW_KEYWORDS = new Set([
  'IF', 'ELSE', 'ENDIF', 'GOTO', 'GOTOF', 'GOTOB', 'GOTOC', 'WHILE', 'ENDWHILE', 'FOR', 'ENDFOR',
  'LOOP', 'ENDLOOP', 'REPEAT', 'UNTIL', 'DEF', 'CALL',
])

/** Features recognised but not simulated yet → warning naming the phase that adds them. */
const LATER: Record<string, string> = {
  TRANSMIT: 'Mill-Turn (TRANSMIT)', TRACYL: 'Mill-Turn (TRACYL)',
  IF: '1e (program flow)', ELSE: '1e (program flow)', ENDIF: '1e (program flow)', GOTO: '1e (program flow)',
  GOTOF: '1e (program flow)', GOTOB: '1e (program flow)', GOTOC: '1e (program flow)', WHILE: '1e (program flow)',
  ENDWHILE: '1e (program flow)', FOR: '1e (program flow)', ENDFOR: '1e (program flow)', LOOP: '1e (program flow)',
  ENDLOOP: '1e (program flow)', REPEAT: '1e (program flow)', UNTIL: '1e (program flow)', CALL: '1e (subprograms)',
  DEF: '1e (variables)',
}

const KNOWN_CALLS_IGNORED = new Set(['MSG', 'WORKPIECE', 'SETMS', 'G_GROUP', 'CYCLE832', 'STOPRE', 'WRITE', 'DISPLON', 'DISPLOF'])

class DiagnosticSink {
  readonly items: Diagnostic[] = []
  private counts = new Map<string, number>()
  constructor(private perKey = 3) {}

  /** Same `key` is reported at most `perKey` times; the rest are counted. */
  add(line: number, severity: Severity, message: string, key = message) {
    const n = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, n)
    if (n <= this.perKey) this.items.push({ line, severity, message })
  }

  finish() {
    for (const [key, n] of this.counts) {
      if (n > this.perKey) {
        this.items.push({ line: 0, severity: 'info', message: `"${key}" repeated ${n - this.perKey} more time(s)` })
      }
    }
    this.items.sort((a, b) => (a.line || Infinity) - (b.line || Infinity))
    return this.items
  }
}

interface AxisWord { value: number; mode?: PosMode; line: number }

export function interpret(text: string, opts: InterpretOptions = {}): InterpretResult {
  const dialect: Dialect = !opts.dialect || opts.dialect === 'auto' ? detectDialect(text) : opts.dialect
  const blocks = lexProgram(text, dialect)
  const diag = new DiagnosticSink()
  const moves: ProgramMove[] = []
  const toolChanges: ToolChange[] = []
  const usedAxes: Partial<Record<AxisLetter, number>> = {}

  // ---- Modal state ----
  const pos: Pos6 = { x: 0, y: 0, z: 0, a: 0, b: 0, c: 0, ...opts.start }
  let motion: 0 | 1 | 2 | 3 = opts.initialMotion ?? 0
  let plane: Plane = 17
  let absolute = true
  let feedMode: FeedMode = 'G94'
  let inch = false
  let inchFeed = false // G700 (Sinumerik) / G20 (Fanuc) also scale F
  let diamon = false
  let workOffset = opts.initialWorkOffset ?? 'G500'
  let feed = 0
  let spindle = 0
  let tool: ProgramMove['tool'] = { T: null, D: 1 }
  let feedWarned = false
  const params = new Map<string, number>()
  let ended = false

  // ---- Frames, offsets, tools ----
  const setup = opts.setup
  let frameR = IDENTITY3
  let frameT: [number, number, number] = [0, 0, 0]
  let rotShift: [number, number, number] = [0, 0, 0]
  // CYCLE800 swivel frame (sits between the work offset and the programmable frame)
  let swR = IDENTITY3
  let swT: [number, number, number] = [0, 0, 0]
  let swivelActive = false
  let traori = false

  // ---- Drilling cycles ----
  /** Sinumerik MCALL modal cycle: runs after every block with motion until MCALL alone. */
  let modalCycle: { name: string; args: (number | undefined)[]; line: number; used: boolean } | null = null
  /** Fanuc canned cycle state (G73/G81…G89 modal until G80 or a G0–G3). */
  let fanucCycle: { code: number; initial: number | null; r?: number; z?: number; q?: number; p?: number } | null = null
  let fanucReturnToR = false
  let fanucCycleThisBlock = false
  // Tool becomes active on M6 when the program uses M6, otherwise as soon as T is programmed
  const usesM6 = blocks.some(b => b.words.some(w => w.kind === 'addr' && w.letter === 'M' && w.value === 6))
  let selectedTool: string | null = null
  let activeTool: string | null = null
  let fanucLengthComp = false
  let fanucH: string | null = null
  const toolsUsed: string[] = []
  const workOffsetsUsed: string[] = []
  const noteUsed = (list: string[], k: string) => { if (!list.includes(k)) list.push(k) }
  const warnedOnce = new Set<string>()
  const warnOnce = (key: string, line: number, message: string, severity: Severity = 'warning') => {
    if (warnedOnce.has(key)) return
    warnedOnce.add(key)
    diag.add(line, severity, message, key)
  }

  const reportCycleIssues = (issues: CycleIssue[], line: number, key: string) => {
    for (const i of issues) warnOnce(`${key} ${i.message}`, line, i.message, i.severity)
  }
  const warnUnusedCycle = (c: { name: string; line: number }) => {
    diag.add(c.line, 'warning', `MCALL ${c.name} was cancelled before any block with motion — no hole drilled (the block after MCALL needs X/Y)`, 'mcall unused')
  }

  const offsetFor = (name: string, line: number): AxisOffsets => {
    if (name === 'G500' || !setup) return ZERO_OFFSETS
    const o = setup.workOffsets[name]
    if (!o) {
      warnOnce(`wo ${name}`, line, `Work offset ${name} is not defined — zero used (set it in Setup)`)
      return ZERO_OFFSETS
    }
    return o
  }
  const toolFor = (key: string | null, line: number) => {
    if (key === null || !setup) return null
    const t = setup.tools[key]
    if (!t) warnOnce(`tool ${key}`, line, `Tool "${key}" is not in the tool table — length 0 (set it in Setup)`)
    return t ?? null
  }
  const currentXf = (line: number): MoveTransform => {
    // Length: Sinumerik — active tool with D ≠ 0; Fanuc — only under G43 with H
    const lengthKey = dialect === 'fanuc' ? (fanucLengthComp ? fanucH : null) : (tool.D !== 0 ? activeTool : null)
    const length = toolFor(lengthKey, line)?.length ?? 0
    const radius = (setup && activeTool !== null ? setup.tools[activeTool]?.radius : undefined) ?? 0
    // Total frame WCS → BCS: swivel ∘ programmable
    const R = mul3(swR, frameR)
    const st = apply3(swR, frameT)
    return {
      R, t: [st[0] + swT[0], st[1] + swT[1], st[2] + swT[2]], rotShift, offset: offsetFor(workOffset, line),
      toolVec: toolVector(plane, length), toolLength: length, toolRadius: radius, toolKey: activeTool,
    }
  }

  const lookup = (name: string) => params.get(name) ?? (/^R\d+$/.test(name) ? 0 : undefined)

  /**
   * CYCLE800(_FR, _TC, _ST, _MODE, _X0, _Y0, _Z0, _A, _B, _C, _X1, _Y1, _Z1, _DIR, …)
   * Swivel plane: frame = TRANS(X0,Y0,Z0) · R · TRANS(X1,Y1,Z1). In axis-by-axis mode the
   * bits of _MODE give the rotation order (bits 1-0 first axis, 3-2 second, 5-4 third:
   * 1=X, 2=Y, 3=Z), e.g. 57 = X,Y,Z; 39 = Z,X,Y; 27 = Z,Y,X; 45 = X,Z,Y.
   * CYCLE800() or _TC = "0" resets. Returns the rotary positioning request, or null.
   */
  const applyCycle800 = (args: string[], line: number): ProgramMove['swivel'] | null => {
    const num = (i: number): number => {
      const s = (args[i] ?? '').trim()
      if (s === '') return 0
      try { return evaluate(s, lookup) } catch (e) {
        diag.add(line, 'error', `CYCLE800 argument ${i + 1}: ${e instanceof Error ? e.message : String(e)}`)
        return 0
      }
    }
    const tc = (args[1] ?? '').trim().replace(/^"|"$/g, '')
    const allEmpty = args.every(a => a.trim() === '')
    if (allEmpty || tc === '0') {
      swR = IDENTITY3; swT = [0, 0, 0]; swivelActive = false
      return null
    }
    const fr = num(0)
    const additive = (num(2) & 1) === 1
    const mode = num(3)
    const type = mode & 0b11000000
    if (type !== 0) {
      diag.add(line, 'warning', `CYCLE800 _MODE=${mode}: only axis-by-axis rotation (_MODE < 64) is simulated — ignored`, 'CYCLE800 mode')
      return null
    }
    const order = [mode & 3, (mode >> 2) & 3, (mode >> 4) & 3]
    const angles = [num(7), num(8), num(9)]
    let R = IDENTITY3
    order.forEach((ax, i) => {
      if (ax === 1) R = mul3(R, rotX(angles[i]))
      else if (ax === 2) R = mul3(R, rotY(angles[i]))
      else if (ax === 3) R = mul3(R, rotZ(angles[i]))
      else if (angles[i] !== 0) diag.add(line, 'warning', `CYCLE800 _MODE=${mode} has no axis for angle ${i + 1} — ignored`, 'CYCLE800 order')
    })
    const s = (inch ? 25.4 : 1)
    const x0: [number, number, number] = [num(4) * s, num(5) * s, num(6) * s]
    const x1: [number, number, number] = [num(10) * s, num(11) * s, num(12) * s]
    const r1 = apply3(R, x1)
    const fR = R
    const fT: [number, number, number] = [x0[0] + r1[0], x0[1] + r1[1], x0[2] + r1[2]]
    if (additive) {
      const t = apply3(swR, fT)
      swT = [swT[0] + t[0], swT[1] + t[1], swT[2] + t[2]]
      swR = mul3(swR, fR)
    } else {
      swR = fR; swT = fT
    }
    swivelActive = true
    if (fr !== 0) diag.add(line, 'info', 'CYCLE800 retraction (_FR) is not simulated — rotary axes swivel from the current position', 'CYCLE800 _FR')
    const dirRaw = num(13)
    const dir: -1 | 0 | 1 = dirRaw > 0 ? 1 : dirRaw < 0 ? -1 : 0
    const z = apply3(swR, [0, 0, 1])
    return { toolAxis: z, dir }
  }

  const numberOf = (w: Extract<Word, { kind: 'addr' }>, line: number): number | null => {
    if (w.value !== null) return w.value
    try {
      return evaluate(w.expr ?? '', lookup)
    } catch (e) {
      diag.add(line, 'error', e instanceof ExpressionError ? e.message : `Cannot evaluate ${w.text}`)
      return null
    }
  }

  for (let bi = 0; bi < blocks.length && !ended; bi++) {
    const b = blocks[bi]
    const line = b.line
    if (b.words.length === 0) continue

    // ---- Pass 1: G-codes (modal changes take effect in this block) ----
    let dwellBlock = false
    let machineCoords = false
    fanucCycleThisBlock = false
    for (const w of b.words) {
      if (w.kind !== 'addr' || w.letter !== 'G') continue
      const g = numberOf(w, line)
      if (g === null) continue
      if (dialect === 'fanuc' && FANUC_CYCLES.has(g)) {
        if (!fanucCycle) fanucCycle = { code: g, initial: null }
        else fanucCycle.code = g
        fanucCycleThisBlock = true
        continue
      }
      if (dialect === 'fanuc' && (g === 80 || g === 98 || g === 99)) {
        if (g === 80) fanucCycle = null
        else fanucReturnToR = g === 99
        continue
      }
      switch (g) {
        case 0: case 1: case 2: case 3:
          motion = g
          if (dialect === 'fanuc') fanucCycle = null // a group-01 code cancels a canned cycle
          break
        case 4: dwellBlock = true; break
        case 17: case 18: case 19: plane = g; break
        case 90: absolute = true; break
        case 91: absolute = false; break
        case 93: feedMode = 'G93'; break
        case 94: feedMode = 'G94'; break
        case 95: feedMode = 'G95'; break
        case 53: case 153: machineCoords = true; break
        case 54: case 55: case 56: case 57: workOffset = `G${g}`; noteUsed(workOffsetsUsed, workOffset); break
        case 43: if (dialect === 'fanuc') { fanucLengthComp = true; break } diag.add(line, 'warning', 'G43 is not a Sinumerik code'); break
        case 49: if (dialect === 'fanuc') { fanucLengthComp = false; break } diag.add(line, 'warning', 'G49 is not a Sinumerik code'); break
        case 500: workOffset = 'G500'; break
        case 70: inch = true; inchFeed = false; break
        case 71: inch = false; inchFeed = false; break
        case 700: inch = true; inchFeed = true; break
        case 710: inch = false; inchFeed = false; break
        case 20: if (dialect === 'fanuc') { inch = true; inchFeed = true } else diag.add(line, 'warning', 'G20 is not a Sinumerik code (inch is G70/G700)'); break
        case 21: if (dialect === 'fanuc') { inch = false; inchFeed = false } break
        case 41: case 42:
          diag.add(line, 'warning', `G${g}: cutter radius compensation is not simulated — path shown is the programmed contour`, 'G41/G42')
          break
        default:
          if (dialect === 'fanuc') {
            if (IGNORED_G_FANUC.has(g)) break
            if (LATER_G_FANUC[g]) { diag.add(line, 'warning', `G${g} is not simulated yet — phase ${LATER_G_FANUC[g]}`, `G${g}`); break }
          }
          if (g >= 505 && g <= 599) { workOffset = `G${g}`; noteUsed(workOffsetsUsed, workOffset); break }
          if (!IGNORED_G.has(g)) diag.add(line, 'warning', `G${g} is not supported — ignored`, `G${g}`)
      }
    }

    // ---- Pass 2: everything else ----
    const axisWords: Partial<Record<AxisLetter, AxisWord>> = {}
    const center: { I?: AxisWord; J?: AxisWord; K?: AxisWord } = {}
    let radius: number | null = null
    let turns = 0
    let dwellF: number | null = null
    let dwellS: number | null = null
    let modalCallPending = false
    let skipMotion = false
    let frameCmd: string | null = null
    let rpl: number | null = null
    const orientWords: Partial<Record<'A3' | 'B3' | 'C3', number>> = {}
    let swivelMove: ProgramMove['swivel'] | null = null
    let cycleNow: { name: string; args: (number | undefined)[] } | null = null
    let holes: [number, number][] | null = null
    let cycleCallInBlock = false
    let fanucR: number | undefined
    let fanucQ: number | undefined
    let fanucP: number | undefined
    const evalArgs = (args: string[]): (number | undefined)[] => args.map((s, i) => {
      const t = s.trim()
      if (t === '' || t.startsWith('"')) return undefined
      try { return evaluate(t, lookup) } catch (e) {
        diag.add(line, 'error', `Argument ${i + 1}: ${e instanceof Error ? e.message : String(e)}`)
        return undefined
      }
    })
    const previousTool: string | null = activeTool
    let changeOnM6 = false
    const selectTool = (key: string) => {
      selectedTool = key
      noteUsed(toolsUsed, key)
      if (!usesM6) activeTool = key
    }

    for (const w of b.words) {
      switch (w.kind) {
        case 'assign': {
          if (/^R\d+$/.test(w.name)) {
            try { params.set(w.name, evaluate(w.expr, lookup)) }
            catch (e) { diag.add(line, 'error', e instanceof Error ? e.message : String(e)) }
          } else {
            diag.add(line, 'warning', `Assignment to ${w.name} is not simulated — phase 1e (variables)`, `assign ${w.name}`)
          }
          break
        }
        case 'string':
          if (w.letter === 'T') selectTool(w.value)
          else diag.add(line, 'warning', `${w.text}: string value for ${w.letter} not supported`)
          break
        case 'keyword': {
          const k = w.name
          if (k === 'SUPA') machineCoords = true
          else if (k === 'TRAORI') traori = !opts.ignoreKinematics
          else if (k === 'TRAFOOF') traori = false
          else if (k === 'DIAMON' || k === 'DIAM90') diamon = true
          else if (k === 'DIAMOF') diamon = false
          else if (k === 'MCALL') modalCallPending = true
          else if (k === 'RET') { /* subprogram end in main program: ignore */ }
          else if (FRAME_KEYWORDS.has(k)) {
            // Frame statement: its axis words are frame parameters, applied after this pass
            skipMotion = true
            frameCmd = k
          }
          else if (FLOW_KEYWORDS.has(k)) {
            skipMotion = true
            diag.add(line, 'warning', `${k} is not simulated yet — phase ${LATER[k]}; block skipped, program runs straight through`, k)
          }
          else if (LATER[k]) diag.add(line, 'warning', `${k} is not simulated yet — phase ${LATER[k]}`, k)
          else if (!IGNORED_KEYWORDS.has(k)) diag.add(line, 'warning', `Unknown word "${k}" — ignored`, `kw ${k}`)
          break
        }
        case 'call': {
          const n = w.name
          if (n === 'TRAORI') { traori = !opts.ignoreKinematics; break }
          if (SINUMERIK_CYCLES.has(n)) {
            cycleCallInBlock = true
            const args = evalArgs(w.args)
            if (modalCallPending) {
              if (modalCycle && !modalCycle.used) warnUnusedCycle(modalCycle)
              modalCycle = { name: n, args, line, used: false }
              // Check the parameters now: a wrong order shows up even if no hole follows
              const probe = expandSinumerikCycle(n, args, {
                feed: feed || 100, spindle, w: 0,
                toolRadius: (setup && activeTool !== null ? setup.tools[activeTool]?.radius : undefined) ?? 0,
              })
              reportCycleIssues(probe?.issues ?? [], line, `${n}@${line}`)
            } else {
              cycleNow = { name: n, args }
            }
            break
          }
          if (n === 'HOLES1' || n === 'HOLES2') {
            const r = holePattern(n, evalArgs(w.args))
            reportCycleIssues(r.issues, line, `${n}@${line}`)
            holes = r.points
            if (!modalCycle && !modalCallPending) diag.add(line, 'warning', `${n} without an active MCALL cycle — the tool only visits the positions`, 'holes no mcall')
            break
          }
          if (n === 'CYCLE800' && opts.ignoreKinematics) break
          if (n === 'CYCLE800') {
            const r = applyCycle800(w.args, line)
            if (r) swivelMove = r
            break
          }
          if (FRAME_KEYWORDS.has(n)) { skipMotion = true; diag.add(line, 'warning', `${n}(…) call form is not supported — use "${n} X… Y…"`, n) }
          else if (LATER[n]) diag.add(line, 'warning', `${n} is not simulated yet — phase ${LATER[n]}${modalCallPending ? ' (modal MCALL: holes at following positions are missing)' : ''}`, n)
          else if (!KNOWN_CALLS_IGNORED.has(n)) diag.add(line, 'warning', `Call ${n}(…) is not simulated — ignored`, `call ${n}`)
          break
        }
        case 'unknown':
          diag.add(line, 'error', `Cannot read "${w.text}"`)
          break
        case 'addr': {
          const L = w.letter
          if (L === 'G') break
          const v = numberOf(w, line)
          if (v === null) break
          if ((AXES as string[]).includes(L)) {
            axisWords[L as AxisLetter] = { value: v, mode: w.mode, line }
          } else if (L === 'I' || L === 'J' || L === 'K') {
            center[L] = { value: v, mode: w.mode, line }
          } else if (L === 'R' && dialect === 'fanuc' && fanucCycle) {
            fanucR = v * (inch ? 25.4 : 1)
          } else if ((L === 'Q' || L === 'P') && dialect === 'fanuc') {
            if (L === 'Q') fanucQ = v * (inch ? 25.4 : 1)
            else fanucP = v
          } else if (L === 'CR' || (L === 'R' && dialect === 'fanuc')) {
            radius = v
          } else if (L === 'TURN') {
            turns = Math.max(0, Math.round(v))
          } else if (L === 'F') {
            if (dwellBlock) dwellF = v
            else feed = inchFeed ? v * 25.4 : v
          } else if (L === 'S') {
            if (dwellBlock) dwellS = v
            else spindle = v
          } else if (L === 'T') {
            selectTool(String(v))
          } else if (L === 'D') {
            tool = { ...tool, D: v }
          } else if (L === 'M') {
            if (v === 2 || v === 30) ended = true
            else if (v === 6) {
              activeTool = selectedTool
              changeOnM6 = true
            }
            else if (v === 17 && dialect === 'sinumerik') { /* end of subprogram */ }
          } else if (L === 'H' && dialect === 'fanuc') {
            fanucH = String(v)
            noteUsed(toolsUsed, fanucH)
          } else if (L === 'RPL' && frameCmd) {
            rpl = v
          } else if (L === 'N' || L === 'H' || L === 'E' || (L === 'O' && dialect === 'fanuc')) {
            // block number inside a line / H & E auxiliary functions / Fanuc program number: no motion
          } else if (L === 'L') {
            diag.add(line, 'warning', `Subprogram call L${v} is not simulated — phase 1e (subprograms)`, 'L call')
          } else if (L === 'R' && dialect === 'sinumerik') {
            diag.add(line, 'warning', `"${w.text}": R without "=" — ignored`)
          } else if (/^(AP|RP|RND|CHF|CHR|ANG|RPL)$/.test(L)) {
            diag.add(line, 'warning', `${L}= (polar/chamfer/contour definition) is not supported — ignored`, L)
          } else if (L === 'A3' || L === 'B3' || L === 'C3') {
            orientWords[L] = v
            if (!traori && !opts.ignoreKinematics) diag.add(line, 'warning', `${L}= orientation vector without TRAORI — ignored`, 'orient without TRAORI')
          } else if (L.length > 1 && /^[XYZABC]\d+$/.test(L)) {
            diag.add(line, 'warning', `Axis address ${L}= is not mapped — ignored`, `addr ${L}`)
          } else {
            diag.add(line, 'warning', `Address ${L} is not supported — ignored`, `addr ${L}`)
          }
        }
      }
    }

    if (changeOnM6 || activeTool !== previousTool) {
      toolChanges.push({ blockIndex: bi, line, command: changeOnM6 ? 'M6' : 'T',
        from: previousTool, to: activeTool, startZ: pos.z })
    }

    // ---- MCALL alone: end of the modal cycle ----
    if (modalCallPending && !cycleCallInBlock) {
      if (modalCycle && !modalCycle.used) warnUnusedCycle(modalCycle)
      modalCycle = null
    }

    // ---- Frame statements (TRANS/ATRANS/ROT/AROT …) ----
    if (frameCmd) {
      const val = (L: AxisLetter) => axisWords[L]?.value ?? 0
      const lin = (L: AxisLetter) => val(L) * (inch ? 25.4 : 1)
      const hasArgs = Object.keys(axisWords).length > 0 || rpl !== null
      if (!hasArgs) {
        // Bare TRANS / ROT / SCALE / MIRROR: delete the whole programmable frame
        frameR = IDENTITY3; frameT = [0, 0, 0]; rotShift = [0, 0, 0]
      } else if (frameCmd === 'TRANS' || frameCmd === 'ATRANS') {
        const v: [number, number, number] = [lin('X'), lin('Y'), lin('Z')]
        const r: [number, number, number] = [val('A'), val('B'), val('C')]
        if (frameCmd === 'TRANS') { frameR = IDENTITY3; frameT = v; rotShift = r }
        else {
          const rv = apply3(frameR, v)
          frameT = [frameT[0] + rv[0], frameT[1] + rv[1], frameT[2] + rv[2]]
          rotShift = [rotShift[0] + r[0], rotShift[1] + r[1], rotShift[2] + r[2]]
        }
      } else if (frameCmd === 'ROT' || frameCmd === 'AROT') {
        const R = rpl !== null ? rotInPlane(plane, rpl) : rotRPY(val('X'), val('Y'), val('Z'))
        if (frameCmd === 'ROT') { frameR = R; frameT = [0, 0, 0]; rotShift = [0, 0, 0] }
        else frameR = mul3(frameR, R)
      } else {
        diag.add(line, 'warning', `${frameCmd} with arguments is not simulated — scaling/mirroring ignored`, frameCmd)
      }
      continue
    }

    if (skipMotion) continue

    // ---- Fanuc canned cycle: the tool-axis word is the depth, X/Y only position ----
    let fanucRun = false
    const savedMotion: 0 | 1 | 2 | 3 = motion
    if (dialect === 'fanuc' && fanucCycle && !dwellBlock) {
      const TL = TOOL_LETTER[plane]
      const zw = axisWords[TL]
      if (zw) { fanucCycle.z = zw.value * (inch ? 25.4 : 1); delete axisWords[TL] }
      if (fanucR !== undefined) fanucCycle.r = fanucR
      if (fanucQ !== undefined) fanucCycle.q = fanucQ
      if (fanucP !== undefined) fanucCycle.p = fanucP
      if (fanucCycle.initial === null) fanucCycle.initial = pos[TOOL_KEY[plane]]
      fanucRun = fanucCycleThisBlock || Object.keys(axisWords).length > 0
      motion = 0 // positioning between holes is rapid
    }

    const xf = currentXf(line)
    const kin: ProgramMove['kin'] = traori ? 'traori' : swivelActive ? 'swivel' : 'none'
    const programmed = Object.keys(axisWords).join('')
    const orientKeys = Object.keys(orientWords)
    let orient: [number, number, number] | undefined
    if (traori && orientKeys.length > 0) {
      const v: [number, number, number] = [orientWords.A3 ?? 0, orientWords.B3 ?? 0, orientWords.C3 ?? 0]
      const len = Math.hypot(...v)
      if (len < 1e-12) diag.add(line, 'error', 'Orientation vector A3/B3/C3 is zero')
      else orient = [v[0] / len, v[1] / len, v[2] / len]
    }
    const baseMove = () => ({
      blockIndex: bi, line,
      feed, feedMode, spindle,
      tool: { T: activeTool, D: tool.D }, workOffset, machineCoords, plane, xf,
      kin, programmed, ...(orient ? { orient } : {}),
    })

    // ---- CYCLE800 rotary positioning ----
    if (swivelMove) {
      moves.push({ ...baseMove(), kind: 'swivel', start: { ...pos }, end: { ...pos }, swivel: swivelMove, programmed: '' })
      continue
    }
    if (kin === 'swivel' && (axisWords.A || axisWords.B || axisWords.C)) {
      diag.add(line, 'warning', 'Rotary axis programmed while a CYCLE800 plane is active — ignored (rotaries stay swivelled)', 'rotary in swivel')
    }

    // ---- Dwell ----
    if (dwellBlock) {
      let seconds: number | null = null
      if (dialect === 'fanuc') {
        // Fanuc: G4 P<ms> or G4 X<s>
        if (fanucP !== undefined) seconds = fanucP / 1000
        else if (axisWords.X) seconds = axisWords.X.value
      } else if (dwellF !== null) seconds = dwellF
      else if (dwellS !== null && spindle > 0) seconds = (dwellS / spindle) * 60
      if (seconds === null) diag.add(line, 'error', dialect === 'fanuc' ? 'G4 without P (ms) or X (s)' : 'G4 without F (seconds) or S (revolutions)')
      else moves.push({ ...baseMove(), kind: 'dwell', start: { ...pos }, end: { ...pos }, dwell: seconds })
      continue
    }

    // ---- Motion of this block; returns whether the block traversed (programmed axes) ----
    const moved = ((): boolean => {
    let end: Pos6 = { ...pos }
    let hasAxis = false

    if (machineCoords) {
      // G53/G153/SUPA: programmed values are machine axis positions. Convert the target to
      // program coordinates under the current transform, so the axes end exactly there.
      // Sinumerik keeps the tool length active in G53; Fanuc G53 positions the axis itself.
      const m = toMachine(xf, pos)
      for (const L of AXES) {
        const aw = axisWords[L]
        if (!aw) continue
        hasAxis = true
        if (usedAxes[L] === undefined) usedAxes[L] = line
        const k = KEY[L]
        const isLinear = LINEAR.includes(L)
        let v = aw.value * (isLinear && inch ? 25.4 : 1)
        if (isLinear && dialect !== 'fanuc') v += xf.toolVec[LINEAR.indexOf(L)]
        m[k] = v
      }
      end = fromMachine(xf, m)
      if (hasAxis) {
        moves.push({ ...baseMove(), kind: motion === 0 ? 'rapid' : 'linear', start: { ...pos }, end })
        Object.assign(pos, end)
      }
      return hasAxis
    }

    for (const L of AXES) {
      const aw = axisWords[L]
      if (!aw) continue
      hasAxis = true
      if (usedAxes[L] === undefined) usedAxes[L] = line
      const k = KEY[L]
      const isLinear = LINEAR.includes(L)
      let v = aw.value
      if (isLinear && inch) v *= 25.4
      if (L === 'X' && diamon) v /= 2
      const mode = aw.mode ?? (absolute ? 'AC' : 'IC')
      if (mode === 'AC') end[k] = v
      else if (mode === 'IC') end[k] = pos[k] + v
      else if (isLinear) {
        diag.add(line, 'error', `${mode}() is only valid for rotary axes (${L})`)
        end[k] = v
      } else {
        // Modulo positioning of a rotary axis: target is 0..360, path chosen by mode
        const cur = pos[k]
        const curMod = ((cur % 360) + 360) % 360
        const tgt = ((v % 360) + 360) % 360
        let d = tgt - curMod
        if (mode === 'DC') { if (d > 180) d -= 360; if (d < -180) d += 360 }
        else if (mode === 'ACP') { if (d < 0) d += 360 }
        else if (mode === 'ACN') { if (d > 0) d -= 360 }
        end[k] = cur + d
      }
    }

    const hasCenter = center.I !== undefined || center.J !== undefined || center.K !== undefined
    const isArc = motion === 2 || motion === 3
    // No axis words → no motion, except a full circle programmed with centre words only ("G2 I-10")
    if (!hasAxis && !(isArc && hasCenter)) return false

    // ---- Feed checks ----
    if (motion !== 0 && feed <= 0 && !feedWarned) {
      diag.add(line, 'error', 'Feed motion without F programmed (Sinumerik alarm 10860)')
      feedWarned = true
    }
    if (motion !== 0 && feedMode === 'G95' && spindle <= 0) {
      diag.add(line, 'warning', 'G95 (feed per revolution) with spindle speed S = 0 — time estimate uses F as mm/min', 'G95 S0')
    }

    if (!isArc) {
      moves.push({ ...baseMove(), kind: motion === 0 ? 'rapid' : 'linear', start: { ...pos }, end })
      Object.assign(pos, end)
      return true
    }

    // ---- Arc ----
    const arc = computeArc(pos, end, plane, motion === 2, center, radius, turns, inch, line, diag)
    if (arc) {
      moves.push({ ...baseMove(), kind: 'arc', start: { ...pos }, end, arc })
    }
    Object.assign(pos, end)
    return true
    })()
    motion = savedMotion

    // ---- Cycles after the motion ----
    const runCycle = (steps: CycleStep[]) => {
      const k = TOOL_KEY[plane]
      const L = TOOL_LETTER[plane]
      for (const st of steps) {
        if (st.kind === 'dwell') {
          moves.push({ ...baseMove(), kind: 'dwell', start: { ...pos }, end: { ...pos }, dwell: st.seconds, programmed: '' })
          continue
        }
        if (st.kind === 'plane') {
          const [uk, vk] = PLANE_AXES[plane]
          if (Math.abs(st.u - pos[uk]) < 1e-9 && Math.abs(st.v - pos[vk]) < 1e-9) continue
          const end: Pos6 = { ...pos, [uk]: st.u, [vk]: st.v }
          moves.push({
            ...baseMove(), kind: st.rapid ? 'rapid' : 'linear', start: { ...pos }, end, programmed: (uk + vk).toUpperCase(),
            ...(!st.rapid && st.feed ? { feed: st.feed, feedMode: 'G94' as const } : {}),
          })
          Object.assign(pos, end)
          continue
        }
        if (Math.abs(st.w - pos[k]) < 1e-9) continue
        const end: Pos6 = { ...pos, [k]: st.w }
        moves.push({
          ...baseMove(), kind: st.kind === 'rapid' ? 'rapid' : 'linear', start: { ...pos }, end, programmed: L,
          ...(st.kind === 'linear' ? { feed: st.feed, feedMode: 'G94' as const } : {}),
        })
        Object.assign(pos, end)
      }
    }
    const feedMmMin = feedMode === 'G95' ? feed * spindle : feed
    const runSinumerik = (c: { name: string; args: (number | undefined)[] }, key: string) => {
      const r = expandSinumerikCycle(c.name, c.args, { feed: feedMmMin, spindle, w: pos[TOOL_KEY[plane]], toolRadius: xf.toolRadius })
      if (!r) return
      reportCycleIssues(r.issues, line, key)
      runCycle(r.steps)
    }
    if (moved && modalCycle) { modalCycle.used = true; runSinumerik(modalCycle, `${modalCycle.name}@${modalCycle.line}`) }
    if (cycleNow) runSinumerik(cycleNow, `${cycleNow.name}@${line}`)
    if (holes) {
      const [uk, vk] = PLANE_AXES[plane]
      for (const [u, v] of holes) {
        const end: Pos6 = { ...pos, [uk]: u, [vk]: v }
        moves.push({ ...baseMove(), kind: 'rapid', start: { ...pos }, end, programmed: (uk + vk).toUpperCase() })
        Object.assign(pos, end)
        if (modalCycle) { modalCycle.used = true; runSinumerik(modalCycle, `${modalCycle.name}@${modalCycle.line}`) }
      }
    }
    if (fanucRun && fanucCycle) {
      const fc = fanucCycle
      if (fc.z === undefined || fc.r === undefined) {
        diag.add(line, 'error', `G${fc.code}: ${fc.z === undefined ? 'Z (depth)' : 'R (R plane)'} not programmed`, `fanuc cycle params ${fc.code}`)
      } else {
        const initial = fc.initial ?? pos[TOOL_KEY[plane]]
        const r = absolute ? fc.r : initial + fc.r
        const z = absolute ? fc.z : r + fc.z
        const res = expandFanucCycle({
          code: fc.code, r, z, initial, returnToR: fanucReturnToR, q: fc.q, p: fc.p, feed: feedMmMin, spindle,
        })
        reportCycleIssues(res.issues, line, `G${fc.code}@${line}`)
        runCycle(res.steps)
      }
    }
  }

  return { blocks, moves, toolChanges, diagnostics: diag.finish(), usedAxes, ended, dialect, toolsUsed, workOffsetsUsed }
}

/** Tool axis per working plane (drilling cycles, tool length). */
const TOOL_KEY: Record<Plane, 'x' | 'y' | 'z'> = { 17: 'z', 18: 'y', 19: 'x' }
const TOOL_LETTER: Record<Plane, AxisLetter> = { 17: 'Z', 18: 'Y', 19: 'X' }

/** In-plane (u, v) and helix (w) components for each working plane, right-handed. */
const PLANE_AXES: Record<Plane, [keyof Pos6, keyof Pos6, keyof Pos6]> = {
  17: ['x', 'y', 'z'],
  18: ['z', 'x', 'y'],
  19: ['y', 'z', 'x'],
}
const CENTER_WORD: Record<'x' | 'y' | 'z', 'I' | 'J' | 'K'> = { x: 'I', y: 'J', z: 'K' }

function computeArc(
  start: Pos6, end: Pos6, plane: Plane, cw: boolean,
  center: { I?: AxisWord; J?: AxisWord; K?: AxisWord },
  radiusWord: number | null, turns: number, inch: boolean,
  line: number, diag: DiagnosticSink,
): ProgramMove['arc'] | null {
  const [uk, vk, wk] = PLANE_AXES[plane]
  const u0 = start[uk], v0 = start[vk]
  const u1 = end[uk], v1 = end[vk]
  const chord = Math.hypot(u1 - u0, v1 - v0)
  const scale = inch ? 25.4 : 1
  let cu: number, cv: number

  if (radiusWord !== null) {
    const r = Math.abs(radiusWord) * scale
    if (chord < 1e-6) {
      diag.add(line, 'error', 'Full circle cannot be programmed with CR=/R — use I/J/K')
      return null
    }
    const half = chord / 2
    let h2 = r * r - half * half
    if (h2 < 0) {
      if (h2 < -Math.max(1e-4, 1e-6 * r * r)) {
        diag.add(line, 'error', `Arc radius ${r.toFixed(3)} is smaller than half the chord ${half.toFixed(3)} (Sinumerik alarm 14040)`)
        return null
      }
      h2 = 0
    }
    const h = Math.sqrt(h2)
    const mu = (u0 + u1) / 2, mv = (v0 + v1) / 2
    // Unit normal to the chord pointing to the RIGHT of the travel direction
    const nu = (v1 - v0) / chord, nv = -(u1 - u0) / chord
    // CW with a minor arc (CR>0) → centre on the right; CCW → left; CR<0 flips it (major arc)
    const side = (cw ? 1 : -1) * (radiusWord >= 0 ? 1 : -1)
    cu = mu + side * h * nu
    cv = mv + side * h * nv
  } else {
    const word = (axis: keyof Pos6): number => {
      const w = center[CENTER_WORD[axis as 'x' | 'y' | 'z']]
      if (!w) return start[axis] // missing centre word = 0 offset
      const v = w.value * scale
      return w.mode === 'AC' ? v : start[axis] + v
    }
    cu = word(uk)
    cv = word(vk)
  }

  const rs = Math.hypot(u0 - cu, v0 - cv)
  const re = Math.hypot(u1 - cu, v1 - cv)
  if (rs < 1e-6) {
    diag.add(line, 'error', 'Arc radius is zero — check I/J/K and the working plane (G17/G18/G19)')
    return null
  }
  if (Math.abs(rs - re) > Math.max(0.01, 1e-4 * rs)) {
    diag.add(line, 'warning',
      `Arc end point is not on the circle: start radius ${rs.toFixed(3)}, end radius ${re.toFixed(3)} (Sinumerik alarm 14040 if over tolerance)`,
      'arc radius mismatch')
  }

  const a0 = Math.atan2(v0 - cv, u0 - cu)
  const a1 = Math.atan2(v1 - cv, u1 - cu)
  let sweep = a1 - a0
  const fullCircle = chord < 1e-6
  if (cw) {
    if (fullCircle) sweep = -2 * Math.PI
    else { while (sweep >= 0) sweep -= 2 * Math.PI; while (sweep < -2 * Math.PI) sweep += 2 * Math.PI }
    sweep -= turns * 2 * Math.PI
  } else {
    if (fullCircle) sweep = 2 * Math.PI
    else { while (sweep <= 0) sweep += 2 * Math.PI; while (sweep > 2 * Math.PI) sweep -= 2 * Math.PI }
    sweep += turns * 2 * Math.PI
  }

  const c = { x: start.x, y: start.y, z: start.z }
  ;(c as Record<string, number>)[uk] = cu
  ;(c as Record<string, number>)[vk] = cv
  void wk
  return { center: c, plane, cw, radius: rs, endRadius: re, sweep }
}
