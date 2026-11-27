import { useEffect, useId, useRef, useState } from 'react'
import { THRESHOLDS } from '../config'
import useDismiss from '../hooks/useDismiss'
import { isRevealing, revealSoon } from '../lib/reveal'
import { formatBytes, levelFor } from '../lib/format'
import { DiskIcon } from './Icons'

// How long the pointer must rest on the button before the list opens, and
// how long it may be away before it closes. The first stops a pass across
// the panel on the way somewhere else from flashing a window open; the second
// lets the pointer cross the gap between the button and the window.
const OPEN_DELAY = 140
const CLOSE_DELAY = 260

/**
 * The Specifications panel's Partitions button, and the small window it
 * opens: every partition on the machine, with its file system, its drive and
 * how full it is.
 *
 * Opens on hover for a look and on click to stay: a hover-opened window
 * closes when the pointer leaves, a clicked one stays until it is clicked
 * again, Escape is pressed or something outside it is. Keyboard users get
 * the click path - Enter or Space on the button.
 *
 * @param rows        from lib/partitions.js; the button is not drawn without any
 * @param thresholds  the machine's disk `{ warn, crit }` (lib/thresholds.js);
 *                    the fixed THRESHOLDS.disk when not given
 */
export default function PartitionsPopover({ rows, thresholds = THRESHOLDS.disk }) {
  // 'hover' | 'pinned' | null
  const [open, setOpen] = useState(null)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const popRef = useRef(null)
  const timer = useRef(null)
  const popId = useId()

  const close = () => setOpen(null)
  useDismiss(open !== null, close, rootRef, { onEscape: () => buttonRef.current?.focus() })
  useEffect(() => () => clearTimeout(timer.current), [])

  if (!rows?.length) return null

  const later = (fn, ms) => {
    clearTimeout(timer.current)
    timer.current = setTimeout(fn, ms)
  }
  // Mouse only: a touch "hover" arrives just before the click, and would
  // open the window for the click to pin - or, worse, to close.
  const onEnter = (e) => {
    if (e.pointerType !== 'mouse') return
    if (open) clearTimeout(timer.current)
    else
      later(() => {
        setOpen((o) => o ?? 'hover')
        // A hover is not a click, so the app-wide listener does not see it.
        revealSoon(() => popRef.current)
      }, OPEN_DELAY)
  }
  const onLeave = (e) => {
    if (e.pointerType !== 'mouse') return
    if (open === 'pinned') return
    // Just after opening scrolled the page, a "leave" is the page moving
    // under a still pointer, not the pointer moving away: give it longer.
    later(() => setOpen((o) => (o === 'hover' ? null : o)), CLOSE_DELAY + (isRevealing() ? 600 : 0))
  }
  const onClick = () => {
    clearTimeout(timer.current)
    setOpen((o) => (o === 'pinned' ? null : 'pinned'))
  }

  // Disk space only: swap is memory's overflow, not storage.
  const disks = rows.filter((r) => !r.swap)
  const total = disks.reduce((sum, r) => sum + (r.size || 0), 0)

  return (
    <div className="partitions" ref={rootRef} onPointerEnter={onEnter} onPointerLeave={onLeave}>
      <button
        ref={buttonRef}
        type="button"
        className={`ghost-btn partitions-btn${open ? ' open' : ''}`}
        onClick={onClick}
        aria-expanded={open !== null}
        aria-controls={open ? popId : undefined}
        aria-haspopup="dialog"
        title="Every partition on this machine"
      >
        <DiskIcon />
        <span>Partitions</span>
        <span className="partitions-count">{disks.length}</span>
      </button>

      {open && (
        <div id={popId} ref={popRef} className="partitions-pop" role="dialog" aria-label="Partitions">
          <div className="partitions-pop-head">
            <span>
              {disks.length} partition{disks.length === 1 ? '' : 's'}
              {disks.length < rows.length ? ' + swap' : ''}
            </span>
            <span className="partitions-pop-total">{formatBytes(total)} in all</span>
          </div>
          <ul className="partitions-list">
            {rows.map((r) => {
              const status = levelFor(r.percent, thresholds) || 'ok'
              const detail = [r.label, r.fs, r.disk && [r.media, r.disk].filter(Boolean).join(' · ')]
                .filter(Boolean)
                .join(' · ')
              return (
                <li key={`${r.name}\u0000${r.label}`} className={`partition${r.system ? ' partition--system' : ''}${r.swap ? ' partition--swap' : ''}`}>
                  <div className="partition-top">
                    <span className="partition-name">{r.name}</span>
                    {r.system && <span className="partition-tag">system</span>}
                    {r.swap && <span className="partition-tag">memory</span>}
                    <span className="partition-size">
                      {r.used != null ? `${formatBytes(r.used)} / ` : ''}
                      {r.size != null ? formatBytes(r.size) : '—'}
                    </span>
                  </div>
                  {detail && <div className="partition-detail">{detail}</div>}
                  {r.percent != null && (
                    <div className="partition-meter">
                      <span className="partition-bar" aria-hidden="true">
                        <span
                          className={`partition-bar-fill fill-${status}`}
                          style={{ width: `${Math.min(100, Math.max(0, r.percent))}%` }}
                        />
                      </span>
                      <span className={`partition-pct text-${status}`}>{r.percent.toFixed(0)}%</span>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
