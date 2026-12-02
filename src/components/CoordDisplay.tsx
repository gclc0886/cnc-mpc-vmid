import { useMachineStore, cncCoordinatesOf } from '../store/useMachineStore'
import { useLiveVersion } from '../hooks/useLiveVersion'
import { formatLetters } from '../engine/CncCoordinates'

type StoreState = ReturnType<typeof useMachineStore.getState>

/** Angular speed of each driven rotary axis at the current sample, from sample times (deg/min). */
function rotaryRates(s: StoreState): { name: string; rate: number }[] {
  const { toolPath, currentStep, axisMapping } = s
  if (!axisMapping || currentStep < 1 || currentStep >= toolPath.length) return []
  const pt = toolPath[currentStep]
  const prev = toolPath[currentStep - 1]
  const dt = pt.t - prev.t
  if (dt <= 1e-9) return []
  const out: { name: string; rate: number }[] = []
  ;(['a', 'b', 'c'] as const).forEach((k, i) => {
    const name = axisMapping.rotary[i]
    const d = Math.abs(pt[k] - prev[k])
    if (name && d > 1e-6) out.push({ name, rate: (d / dt) * 60 })
  })
  return out
}

/**
 * Overlay with MCS / WCS as the control shows them, the tool tip on the part,
 * feed and limit warnings. Re-renders at most ~10 Hz during playback (useLiveVersion).
 */
export function CoordDisplay() {
  useLiveVersion()
  const s = useMachineStore.getState()
  const { chain, toolPath, currentStep, stepViolations } = s
  const cnc = cncCoordinatesOf(s)
  if (!chain || !cnc) return null

  const categoryBadge = chain.machineCategory.replace(/_/g, ' ').toUpperCase()
  const pt = toolPath.length > 0 ? toolPath[currentStep] : undefined
  const [px, py, pz] = cnc.part
  // Active tool (after M6) of the move this sample belongs to
  const move = pt ? s.programMoves[pt.moveIndex] : undefined
  const toolName = move?.tool.T ?? null

  return (
    <div className="coord-display">
      <div className="category-badge">{categoryBadge}</div>
      {move && (
        <div className="tool-name" title="Active tool (after M6) at this step: name, cutting edge D, length and radius used by the simulation">
          {toolName === null ? 'T: —' : /^\d+$/.test(String(toolName)) ? `T${toolName}` : `T="${toolName}"`} D{move.tool.D}
          {pt && pt.toolLen ? `  L=${pt.toolLen.toFixed(3)}` : ''}
          {pt && pt.toolRadius ? `  R=${pt.toolRadius.toFixed(3)}` : ''}
        </div>
      )}
      <div className="mcs" title="Machine axis positions (as the control's MCS)">
        MCS: {formatLetters(cnc.mcs)}
      </div>
      <div className="wcs" title="Workpiece coordinates as the control shows them: programmed point (frame, work offset, tool length)">
        WCS: {formatLetters(cnc.wcs)}
      </div>
      <div className="part" title="Tool tip on the part: table frame that turns with the rotary axes, no work offset">
        Part: X={px.toFixed(3)} Y={py.toFixed(3)} Z={pz.toFixed(3)}
      </div>
      {stepViolations.length > 0 && (
        <div className="limit-warning">
          LIMIT: {stepViolations.map(v => `${v.axis}=${v.value.toFixed(3)} [${v.min}…${v.max}]`).join('  ')}
        </div>
      )}
      {pt && (
        <div className="feed-display">
          <span>{pt.rapid ? `G0 Rapid ${Math.round(pt.feed)} mm/min` : `F${Math.round(pt.feed)} mm/min`}</span>
          {rotaryRates(s).map(r => (
            <span key={r.name}> {r.name}̇={r.rate.toFixed(0)}°/min</span>
          ))}
        </div>
      )}
    </div>
  )
}
