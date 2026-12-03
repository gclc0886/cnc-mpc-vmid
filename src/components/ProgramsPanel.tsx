import { useEffect, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useMachineStore } from '../store/useMachineStore'
import { listRecentPrograms, forgetRecentProgram, type RecentProgram } from '../api/RecentFiles'
import { openProgramDialog, openRecentProgram } from '../api/FileActions'

const dateFmt = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' })

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** History of opened G-code programs: click opens (re-read from disk) and parses. */
export function ProgramsPanel() {
  const { recentVersion, bumpRecent, currentPath } = useMachineStore(useShallow(s => ({
    recentVersion: s.recentVersion, bumpRecent: s.bumpRecent, currentPath: s.gcodeFile?.path ?? s.gcodeFile?.name ?? null,
  })))
  const [items, setItems] = useState<RecentProgram[] | null>(null)
  const [filter, setFilter] = useState('')

  useEffect(() => {
    let live = true
    listRecentPrograms()
      .then(list => { if (live) setItems(list) })
      .catch(err => { console.error('[recent] list failed:', err); if (live) setItems([]) })
    return () => { live = false }
  }, [recentVersion])

  const forget = async (ref?: string) => {
    if (!ref && !confirm('Очистить историю программ? Файлы на диске не удаляются.')) return
    await forgetRecentProgram(ref)
    bumpRecent()
  }

  const q = filter.trim().toLowerCase()
  const shown = (items ?? []).filter(p => !q || p.name.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q))

  return (
    <section className="programs-panel">
      <h2 className="panel-header">Programs</h2>
      <div className="programs-actions">
        <button className="setup-btn" onClick={openProgramDialog} title="Open a G-code program from a file">Open file…</button>
        {items && items.length > 0 && (
          <button className="programs-clear" onClick={() => forget()} title="Remove all entries from the history">Clear</button>
        )}
      </div>
      {items && items.length > 4 && (
        <input
          className="programs-filter" placeholder="Filter by name or folder" value={filter}
          onChange={e => setFilter(e.target.value)}
        />
      )}
      {items === null ? (
        <p className="programs-empty">Loading…</p>
      ) : items.length === 0 ? (
        <p className="programs-empty">No programs opened yet. Programs opened with «Open file…» appear here.</p>
      ) : (
        <ul className="programs-list">
          {shown.map(p => {
            const active = currentPath !== null && (p.ref === currentPath || (!p.dir && p.name === currentPath))
            return (
              <li key={p.ref} className={`${active ? 'active' : ''}${p.exists ? '' : ' missing'}`}>
                <button
                  className="programs-open" disabled={!p.exists}
                  onClick={() => openRecentProgram(p.ref)}
                  title={p.exists ? `Open ${p.dir ? p.ref : p.name}` : `File not found: ${p.ref}`}
                >
                  <span className="programs-name">{p.name}</span>
                  {p.dir && <span className="programs-dir">{p.dir}</span>}
                  <span className="programs-meta">
                    opened {dateFmt.format(p.openedAt)}
                    {p.exists ? ` · ${size(p.size)}` : ' · file not found'}
                    {p.mtime > 0 && p.mtime > p.openedAt ? ' · changed on disk since' : ''}
                  </span>
                </button>
                <button className="programs-forget" onClick={() => forget(p.ref)} title="Remove from the history (the file stays on disk)" aria-label={`Remove ${p.name} from the history`}>×</button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
