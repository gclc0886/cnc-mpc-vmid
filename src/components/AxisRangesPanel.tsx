import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { axisRanges, lastProgramZ, type Extreme } from '../engine/AxisRanges'
import { useMachineStore } from '../store/useMachineStore'

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false })
const signed = new Intl.NumberFormat('en', { maximumFractionDigits: 3, useGrouping: false, signDisplay: 'exceptZero' })

function toolLabel(key: string | null) {
  if (key === null) return '—'
  return /^\d+$/.test(key) ? `T${key}` : key
}

export function AxisRangesPanel() {
  const { points, moves, blocks, toolChanges, current, parsed, hasText, diagnostics, parse } =
    useMachineStore(useShallow(s => ({
      points: s.toolPath, moves: s.programMoves, blocks: s.parsedBlocks,
      toolChanges: s.toolChanges, current: s.parsedGcode === s.gcode, parsed: s.parsedGcode !== null,
      hasText: s.gcode.length > 0, diagnostics: s.diagnostics, parse: s.parseGcode,
    })))
  const { rows, speeds, zSteps } = useMemo(() => axisRanges(points, moves), [points, moves])
  function goTo(step: number) {
    const s = useMachineStore.getState()
    s.setIsPlaying(false)
    s.applyStep(step)
  }
  function extremeCell(axis: string, kind: string, extreme: Extreme) {
    const line = blocks[points[extreme.step].blockIndex]?.line
    const location = line ? `L${line}` : `Step ${extreme.step}`
    const hint = 'Jump to this sample'
    return (
      <button className="range-jump" onClick={() => goTo(extreme.step)}
        title={hint} aria-label={`${axis} ${kind} ${signed.format(extreme.value)}, ${location}. ${hint}`}>
        {signed.format(extreme.value)}
        <small>{location}</small>
      </button>
    )
  }

  function heightCell(step: number | null) {
    if (step === null) return '—'
    const point = points[step]
    const line = blocks[point.blockIndex]?.line
    return (
      <button className="range-jump" title={`Go to the position on line ${line}`} onClick={() => goTo(step)}>
        {signed.format(moves[point.moveIndex].end.z)}
        <small>L{line}</small>
      </button>
    )
  }

  return (
    <section className="ranges-panel">
      <h2 className="panel-header">Program axis ranges</h2>
      {!current ? (
        <>
          <p>{!hasText ? 'Load or enter a G-code program.' : parsed
            ? 'Program text changed. Parse it to update the ranges.' : 'Parse the current program to calculate its ranges.'}</p>
          {hasText && <button className="setup-btn" onClick={() => parse()}>Parse G-Code</button>}
        </>
      ) : !points.length ? <p>No simulated motion in this program.</p>
        : (
          <>
            <div className="ranges-scroll">
              <table className="ranges-table" aria-label="Program axis ranges">
                <thead><tr><th>Axis</th><th>Min</th><th>Max</th><th title="Maximum minus minimum">Span</th></tr></thead>
                <tbody>{rows.map(({ name, unit, min, max }) => (
                    <tr key={name}>
                      <th scope="row">{name}<small>{unit}</small></th>
                        <td>{extremeCell(name, 'minimum', min)}</td>
                        <td>{extremeCell(name, 'maximum', max)}</td>
                        <td>{number.format(max.value - min.value)}</td>
                    </tr>
                ))}</tbody>
              </table>
            </div>
            <p>Minimum and maximum commanded positions at move endpoints.</p>
            {speeds.length > 0 && <>
              <h2 className="panel-header">Feeds by moving axis</h2>
              <div className="ranges-scroll">
                <table className="ranges-table" aria-label="Feeds by moving axis">
                  <thead><tr><th>Axis</th><th>Max programmed F</th><th>Estimated max rapid</th></tr></thead>
                  <tbody>{speeds.map(({ name, unit, feed, rapid }) => (
                    <tr key={name}>
                      <th scope="row">{name}</th>
                      <td>{Object.entries(feed).map(([mode, peak]) => (
                        <div key={mode}>{extremeCell(name, mode, peak)}<small>{mode}</small></div>
                      ))}</td>
                      <td>{rapid && <>{extremeCell(name, 'peak rapid', rapid)}<small>{unit}</small></>}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <p>Maximum active F on moves involving each axis, grouped by feed mode. Rapid speeds use simulated travel time.</p>
            </>}
          </>
        )}
      {current && toolChanges.length > 0 && (
        <>
          <h2 className="panel-header">Tool changes · Z (mm)</h2>
          <div className="ranges-scroll">
            <table className="ranges-table" aria-label="Tool change heights">
              <thead><tr><th>Tool change</th><th>Z before</th><th>Z after</th><th>Next Z</th></tr></thead>
              <tbody>{toolChanges.map(c => (
                <tr key={c.blockIndex}>
                  <th scope="row">{toolLabel(c.from)} → {toolLabel(c.to)}<small>L{c.line} · {c.command}</small></th>
                  <td>{heightCell(lastProgramZ(zSteps, c.beforeStep))}</td>
                  <td>{heightCell(lastProgramZ(zSteps, c.afterStep))}</td>
                  <td>{heightCell(c.nextZStep)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          <p>Before and after are positions at entry to and end of the change block.
            Next Z is the endpoint of the first following Z move with this tool.
            A dash means no position is available.</p>
        </>
      )}
      {current && diagnostics.some(d => d.severity !== 'info') &&
        <p className="ranges-warning">See Controls for program diagnostics.</p>}
    </section>
  )
}
