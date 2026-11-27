import { useRef, useState } from 'react'
import useDismiss from '../hooks/useDismiss'
import { STACK_VIEWS } from '../lib/views.js'

// ---------------------------------------------------------------------------
// Layout modes for the monitoring stack, on the admin panel's Monitoring
// stack tab.
// ---------------------------------------------------------------------------
// The stack - Prometheus, Alertmanager, the UniDash API, this host and the
// API's own timings - is the tab's (StackPanel.jsx). How it should be laid
// out is the same question every other panel on the board answers.
//
// StackPanel renders the picker in its own heading and puts the choice on its
// board as `data-ud-stack-view`, which fleet.css reads, and keeps the choice
// per browser. `StackViewPicker` is the button and its menu.
// ---------------------------------------------------------------------------

/* One glyph per layout, drawn as the arrangement it produces: stacked rows
   for Compact, four tiles for Grid, a header band over cells for Table.
   Filled rects rather than strokes so they stay legible at 13px, and
   `currentColor` so a glyph follows whatever its row's text is doing. */
const ICONS = {
  compact: [
    [2, 2.4, 12, 1.6],
    [2, 5.9, 12, 1.6],
    [2, 9.4, 12, 1.6],
    [2, 12.9, 12, 1.6],
  ],
  grid: [
    [2, 2, 5.2, 5.2],
    [8.8, 2, 5.2, 5.2],
    [2, 8.8, 5.2, 5.2],
    [8.8, 8.8, 5.2, 5.2],
  ],
  table: [
    [2, 2.4, 12, 2.4],
    [2, 6.5, 5.2, 2.2],
    [8.8, 6.5, 5.2, 2.2],
    [2, 10.4, 5.2, 2.2],
    [8.8, 10.4, 5.2, 2.2],
  ],
}

function ViewIcon({ id }) {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
      {(ICONS[id] || ICONS.grid).map(([x, y, w, h]) => (
        <rect key={`${x}-${y}`} x={x} y={y} width={w} height={h} rx="1.1" />
      ))}
    </svg>
  )
}

/**
 * The layout button and its menu, rendered at the end of the tab's heading.
 * Closes the way the app's own menus do - a click elsewhere, Escape, or a
 * choice.
 */
export function StackViewPicker({ view, onChange }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)

  useDismiss(open, setOpen, rootRef)

  const current = STACK_VIEWS.find((v) => v.id === view) || STACK_VIEWS[0]

  return (
    <span className="ud-stack-views" ref={rootRef}>
      <button
        type="button"
        className={`ud-stack-views-btn${open ? ' open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Layout: ${current.name} — ${current.note}`}
        onClick={() => setOpen((o) => !o)}
      >
        <ViewIcon id={current.id} />
        <span>{current.name}</span>
        <svg
          viewBox="0 0 10 6"
          width="9"
          height="6"
          aria-hidden="true"
          className="ud-stack-views-caret"
        >
          <path
            d="M1 1.5 5 5 9 1.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      </button>

      {open && (
        <span className="ud-stack-views-menu" role="menu">
          {STACK_VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              role="menuitemradio"
              aria-checked={v.id === view}
              onClick={() => {
                onChange(v.id)
                setOpen(false)
              }}
            >
              <ViewIcon id={v.id} />
              <span className="ud-stack-views-name">{v.name}</span>
              <span className="ud-stack-views-note">{v.note}</span>
            </button>
          ))}
        </span>
      )}
    </span>
  )
}
