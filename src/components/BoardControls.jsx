import useBoardLayout from '../hooks/useBoardLayout'
import { hiddenOf, labelOf, panelsOnPage } from '../lib/board'

// ---------------------------------------------------------------------------
// Edit layout: the dock's tile, and the widget checklist the edit bar uses.
// ---------------------------------------------------------------------------
// Arranging a page is done rarely - once to arrange a wall, then left alone -
// so the way in is one tile on the dock (EditLayoutButton, in Sidebar.jsx),
// left off the phone's dock, where nobody arranges a wall. Which panels are shown is chosen on the edit bar's
// Widgets picker (EditBar.jsx, with WidgetChecks below), and so is the
// colour scheme.
//
// It acts on the board of the page on screen - the overview's panels, or a
// server page's widgets, which are one layout for every server - so each
// takes the board's scope. The layout switches that used to unfold here
// (Board or Stacked, Align, Graphs on a server) are on the edit bar now,
// across the top of the page being arranged (EditBar.jsx).
// ---------------------------------------------------------------------------

/** A pencil, for the mode that lets things be moved. */
function EditIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11.2 2.3a1.6 1.6 0 0 1 2.3 2.3L5.6 12.5l-3 .9.9-3z" />
    </svg>
  )
}

// The panels on this page, in the order the app draws them. The set depends
// on the fleet's operating systems (no Updates panel on a Linux-only fleet)
// and on which view is up, so it comes from the panels that registered.
const panelsOf = (board) => panelsOnPage(board.keys, board.scope)

/**
 * Edit layout, as one tile on the dock: pressed, the board of the
 * page on screen becomes editable and the edit bar arrives; pressed again,
 * or Done on the bar, it settles. `aria-pressed` says which, to a screen
 * reader as well as to the eye.
 *
 * Not gated on the board being on: the Board/Stacked switch is on the edit
 * bar, and hiding the way into it when the board is off would make Stacked
 * a one-way door.
 */
export function EditLayoutButton({ scope = 'overview' }) {
  const board = useBoardLayout(scope)
  if (!board) return null
  const { edit, setEdit } = board
  return (
    <button
      type="button"
      className={`ghost-btn sidebar-add ud-edit-layout${edit ? ' is-editing' : ''}`}
      onClick={() => setEdit((v) => !v)}
      // The edit bar and its stylesheet are a lazy chunk (DashboardContent.jsx);
      // fetched on the way to the button, so the bar is styled the moment
      // editing starts. A chunk that has gone is the click's problem.
      onPointerEnter={() => import('./EditBar').catch(() => {})}
      aria-pressed={edit}
      title="Arrange this page: move, resize and hide its panels, and choose its colours"
    >
      <EditIcon />
      <span className="dock-tip">{edit ? 'Editing layout' : 'Edit layout'}</span>
    </button>
  )
}

/** One checkbox per panel on the page, ticked while it is on show: the edit bar's Widgets picker. */
export function WidgetChecks({ board }) {
  const { layout, scope, toggleHidden } = board
  const panels = panelsOf(board)
  if (panels.length === 0) return <p className="ud-dock-note">No panels on this page.</p>
  return panels.map((p) => (
    <label
      key={p.key}
      className="ud-widget"
      title={scope.pinned(p.key) ? 'Always on the board: this is where an outage shows' : undefined}
    >
      <input
        name={`panel-visible-${scope.id}`}
        type="checkbox"
        checked={!hiddenOf(layout, p.key, scope)}
        disabled={scope.pinned(p.key)}
        onChange={() => toggleHidden(p.key)}
      />
      <span className="ud-widget-name">{labelOf(p.key, scope)}</span>
    </label>
  ))
}
