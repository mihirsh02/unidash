import { useEffect, useRef, useState } from 'react'
import { DownloadIcon } from './Icons'

/** What most of them say: the server page's, the fleet's and the audit log's. */
const EXPORT_DATA = { idle: 'Export data', busy: 'Exporting…', done: 'Saved', failed: 'Export failed' }

/**
 * A button that builds a file in the browser and downloads it - the server
 * page's exports (ExportButtons.jsx), the fleet's (FleetExport.jsx) and the
 * audit log viewer's (AuditLog.jsx).
 *
 * Its own module, and importing nothing it builds: the fleet toolbar is on
 * the page's first paint, and what the button makes is fetched on the first
 * press rather than with it.
 *
 * `build(signal, onProgress)` resolves to `{ blob, name }`. A build that
 * reports progress - `onProgress(done, total)` - has it shown on the busy
 * label: "Exporting… 3/7" says a long export is moving.
 *
 * @param labels    what it says in each state; "Export data" and its words
 *                  when not given, which is what most of them say
 * @param command   the name the command palette presses it by (lib/palette.js)
 * @param revokeMs  how long the blob URL outlives the click - Safari has not
 *                  started reading the blob by the time click() returns
 * @param ranges    when given ([{ label, minutes }]), the button opens a
 *                  menu of them, and the one picked is build's third argument
 */
export default function ExportButton({ build, labels = EXPORT_DATA, title, revokeMs, command, className = '', ranges = null }) {
  const [state, setState] = useState('idle') // idle | busy | done | failed
  const [progress, setProgress] = useState(null)
  const [open, setOpen] = useState(false)
  const menuRef = useRef(null)
  // When the build started and the clock it is read against, for the bar's
  // "time left": re-rendered every second while busy.
  const [started, setStarted] = useState(0)
  const [now, setNow] = useState(0)
  useEffect(() => {
    if (state !== 'busy') return undefined
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [state])

  // A click anywhere else, or Escape, closes the menu.
  useEffect(() => {
    if (!open) return undefined
    const away = (e) => {
      if (!menuRef.current?.contains(e.target)) setOpen(false)
    }
    const key = (e) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', key)
    }
  }, [open])
  const timer = useRef(null)
  const controller = useRef(null)

  useEffect(
    () => () => {
      clearTimeout(timer.current)
      controller.current?.abort()
    },
    []
  )

  const settle = (next) => {
    setState(next)
    setProgress(null)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setState('idle'), 2500)
  }

  const run = async (minutes) => {
    if (state === 'busy') return
    setOpen(false)
    const t0 = Date.now()
    setStarted(t0)
    setNow(t0)
    setState('busy')
    controller.current?.abort()
    controller.current = new AbortController()
    try {
      const { blob, name } = await build(
        controller.current.signal,
        (done, total) => setProgress({ done, total }),
        minutes
      )
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), revokeMs)
      settle('done')
    } catch (err) {
      if (err?.name === 'AbortError') return
      settle('failed')
    }
  }

  // How far along, and how long is left: from the steps the build reports;
  // a build that reports none gets a moving bar and the time so far.
  const busy = state === 'busy'
  const fraction = busy && progress?.total > 0 ? progress.done / progress.total : null
  const elapsed = Math.max(0, (now - started) / 1000)
  const left = fraction > 0 && fraction < 1 ? Math.round((elapsed / fraction) * (1 - fraction)) : null
  const timeText = (s) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`)

  const button = (
    <button
      type="button"
      className={`ghost-btn detail-state-btn export-btn${busy ? ' is-busy' : ''}${fraction == null && busy ? ' is-indeterminate' : ''}${state === 'failed' ? ' danger-text' : ''}${className ? ` ${className}` : ''}`}
      style={fraction != null ? { '--export-progress': `${Math.round(fraction * 100)}%` } : undefined}
      onClick={ranges ? () => setOpen((o) => !o) : () => run()}
      disabled={state === 'busy'}
      data-command={command}
      title={title}
      aria-haspopup={ranges ? 'menu' : undefined}
      aria-expanded={ranges ? open : undefined}
    >
      <DownloadIcon />
      {labels[state]}
      {busy && (
        <span className="export-progress" aria-live="polite">
          {fraction != null ? `${Math.round(fraction * 100)}%` : timeText(Math.round(elapsed))}
          {left != null && ` · ~${timeText(left)} left`}
        </span>
      )}
    </button>
  )
  if (!ranges) return button
  return (
    <span className="export-menu" ref={menuRef}>
      {button}
      {open && (
        <span className="export-menu-list" role="menu" aria-label="Export over">
          {ranges.map((r) => (
            <button key={r.minutes} type="button" role="menuitem" onClick={() => run(r.minutes)}>
              {r.label}
            </button>
          ))}
        </span>
      )}
    </span>
  )
}
