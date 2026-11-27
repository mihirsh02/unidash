import { useEffect, useRef, useState } from 'react'
import useBoardLayout from '../hooks/useBoardLayout'
import useStoredState from '../hooks/useStoredState'
import { panelsOnPage, shownOnPage } from '../lib/board'
import { applyScheme, DEFAULT_SCHEME, isScheme, SCHEME_KEY, SCHEMES } from '../lib/colourScheme'
import { CHART_VIEWS } from '../lib/views'
import { WidgetChecks } from './BoardControls'
import { Caret } from './BoardPanel'
import '../editmode.css'

// ---------------------------------------------------------------------------
// The edit bar: the one place edit mode is run from, across the top of the
// page while it lasts.
// ---------------------------------------------------------------------------
// It replaced a block at the foot of the old nav rail, which sat 200px from the
// panels being arranged, held a switch for another page ("Graphs on a
// server", on the overview), and put Done editing below the fold. Each page's
// bar holds only what arranges that page:
//
//   the overview      Widgets, Board or Stacked, Align, Undo, Reset, Done
//   (and the network side's overview, which is arranged the same way)
//   a server's page   Widgets, Graphs, Undo, Reset, Done
//
// It sticks under the top bar as the page scrolls, so Done is never out of
// reach, and Escape does what Done does - except while one of its pickers,
// or a panel's, is open: then Escape closes that first.
//
// Loaded on demand (DashboardContent.jsx), with editmode.css: nothing here or
// there is drawn until somebody starts arranging a page.
// ---------------------------------------------------------------------------

/** A pencil, for the mode that lets things be moved. */
function EditIcon() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11.2 2.3a1.6 1.6 0 0 1 2.3 2.3L5.6 12.5l-3 .9.9-3z" />
    </svg>
  )
}

const BOARD_CHOICES = [
  { id: 'on', name: 'Board', note: 'Panels on a six-column grid, sized and ordered as you set them.' },
  { id: 'off', name: 'Stacked', note: 'One panel per row, full width, in the same order.' },
]
const ALIGN_CHOICES = [
  { id: 'rows', name: 'Equal height', note: 'Panels in a row end on the same line.' },
  { id: 'free', name: 'Free', note: 'Each panel as tall as what it holds.' },
]

/**
 * The bar for one board, or nothing while that board is not being edited.
 *
 * @param scope  'overview', 'server' or 'network': the board of the page on screen
 */
export default function EditBar({ scope }) {
  const board = useBoardLayout(scope)
  if (!board?.edit) return null
  return <Bar board={board} />
}

function Bar({ board }) {
  const { scope, openMenu, setOpenMenu, setEdit, canUndo, undo, reset, setSetting, said } = board
  // Either overview: the network side's is a board like the servers' one.
  const overview = scope.id !== 'server'
  const pageName = scope.id === 'network' ? 'the network overview' : 'the overview'
  const [confirming, setConfirming] = useState(false)
  const resetRef = useRef(null)
  const cancelRef = useRef(null)
  const keepRef = useRef(false)

  // Into the question when it is asked, and back to Reset once it is
  // answered, either way - the button that asked it is where the reader was.
  useEffect(() => {
    if (confirming) cancelRef.current?.focus()
    else if (keepRef.current) resetRef.current?.focus()
    keepRef.current = confirming
  }, [confirming])

  // Escape ends edit mode, like Done - but not while a picker is open (the
  // provider's own listener closes that), not while the reset question is up
  // (Escape answers it with "no"), and not when it was meant for something
  // else that listens for it: a dialog, or the dock's rollup.
  useEffect(() => {
    const ac = new AbortController()
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Escape' || e.defaultPrevented || openMenu != null) return
        if (e.target instanceof Element && e.target.closest('[role="dialog"], [role="menu"], .modal')) return
        if (confirming) {
          setConfirming(false)
          return
        }
        setEdit(false)
      },
      { signal: ac.signal }
    )
    return () => ac.abort()
  }, [openMenu, confirming, setEdit])

  const shown = shownOnPage(board.layout, board.keys, scope)
  const total = panelsOnPage(board.keys, scope).length
  const chart = CHART_VIEWS.find((v) => v.id === board.charts) || CHART_VIEWS[0]
  const mode = BOARD_CHOICES.find((c) => c.id === board.board) || BOARD_CHOICES[0]
  const align = ALIGN_CHOICES.find((c) => c.id === board.align) || ALIGN_CHOICES[0]

  return (
    // No click in the bar reaches the page-wide listener that closes a
    // picker, so the bar closes one itself when the click was anywhere but
    // inside a picker.
    <div
      className="ud-editbar"
      role="region"
      aria-label="Editing layout"
      onClick={(e) => {
        e.stopPropagation()
        if (!e.target.closest('.ud-pick')) setOpenMenu(null)
      }}
    >
      <span className="ud-editbar-title">
        <EditIcon /> Editing layout
      </span>
      {overview && <span className="ud-editbar-hint">Drag a panel by its heading</span>}
      <span className="ud-editbar-gap" />

      <Picker
        board={board}
        id="bar:widgets"
        className="ud-editbar-widgets"
        name={overview ? `Widgets on the board, ${shown} of ${total} shown` : `Widgets on server pages, ${shown} of ${total} shown`}
        label={
          <>
            Widgets <span className="ud-editbar-count">{shown}/{total}</span>
          </>
        }
      >
        <div className="ud-bar-checks">
          {!overview && <p className="ud-dock-note">The same on every server&rsquo;s page.</p>}
          <WidgetChecks board={board} />
        </div>
      </Picker>

      {overview && (
        <Choice board={board} id="bar:board" name="Panels" choices={BOARD_CHOICES} current={mode}
          onChoose={(v) => setSetting('board', v)} />
      )}
      {/* Only meaningful on the board: stacked panels have no rows to
          equalise. */}
      {overview && board.board === 'on' && (
        <Choice board={board} id="bar:align" name="Align" choices={ALIGN_CHOICES} current={align}
          onChoose={(v) => setSetting('align', v)} />
      )}
      {!overview && (
        <Choice board={board} id="bar:graphs" name="Graphs" choices={CHART_VIEWS} current={chart}
          prefix="Graphs: " onChoose={(v) => setSetting('charts', v)} />
      )}

      <Colours />

      {confirming ? (
        // Asked here rather than with confirm(): a browser dialog stops the
        // page's refresh behind it and cannot be styled, or reached by the
        // keyboard any differently from everything else.
        <span className="ud-editbar-confirm" role="group" aria-label="Reset the layout">
          <span className="ud-editbar-ask">
            {overview ? `Put ${pageName} back as it came?` : 'Put every server page back as it came?'}
          </span>
          <button
            type="button"
            className="primary-btn"
            onClick={() => {
              reset()
              setConfirming(false)
            }}
          >
            Reset layout
          </button>
          <button ref={cancelRef} type="button" className="ghost-btn" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </span>
      ) : (
        <>
          <button
            type="button"
            className="ghost-btn"
            disabled={!canUndo}
            onClick={undo}
            aria-label="Undo the last layout change"
            title={canUndo ? 'Undo the last change' : 'Nothing to undo yet'}
          >
            <span aria-hidden="true">↶</span> Undo
          </button>
          <button
            ref={resetRef}
            type="button"
            className="ghost-btn"
            onClick={() => setConfirming(true)}
            title={overview ? `The default layout for ${pageName}` : 'The default layout for server pages'}
          >
            Reset
          </button>
          <button type="button" className="primary-btn ud-editbar-done" onClick={() => setEdit(false)}>
            Done
          </button>
        </>
      )}

      {/* The keyboard moves (a panel's Drag button and the arrow keys) say
          where the panel went, since focus stays on the button. */}
      <span className="visually-hidden" aria-live="polite">
        {said}
      </span>
    </div>
  )
}

/**
 * A button on the bar and the list it opens. One open at a time, across the
 * bar and the panels' view pickers (the provider's `openMenu`); a click
 * elsewhere, Escape and Tab close it, Escape handing focus back to the
 * button; the arrow keys, Home and End move through the list.
 *
 * A press on an entry marked `data-close` closes the list after it has done
 * its work, and hands focus back to the button.
 */
function Picker({ board, id, name, label, className = '', children }) {
  const { openMenu, setOpenMenu } = board
  const open = openMenu === id
  const buttonRef = useRef(null)
  const listRef = useRef(null)

  const items = () =>
    Array.from(listRef.current?.querySelectorAll('button, input:not(:disabled)') ?? [])

  useEffect(() => {
    if (!open) return
    const list = listRef.current
    ;(list?.querySelector('[aria-pressed="true"]') || list?.querySelector('button, input:not(:disabled)'))?.focus()
  }, [open])

  const close = () => {
    setOpenMenu(null)
    buttonRef.current?.focus()
  }

  const onKeyDown = (e) => {
    if (e.key === 'Escape' && open) {
      // Stopped here: this Escape is the picker's, not edit mode's.
      e.stopPropagation()
      close()
      return
    }
    if (e.target === buttonRef.current && e.key === 'ArrowDown') {
      e.preventDefault()
      if (open) items()[0]?.focus()
      else setOpenMenu(id)
      return
    }
    if (!listRef.current?.contains(e.target)) return
    if (e.key === 'Tab') {
      setOpenMenu(null)
      return
    }
    const list = items()
    const i = list.indexOf(e.target)
    const next =
      e.key === 'ArrowDown' ? list[(i + 1) % list.length]
        : e.key === 'ArrowUp' ? list[(i - 1 + list.length) % list.length]
          : e.key === 'Home' ? list[0]
            : e.key === 'End' ? list[list.length - 1]
              : null
    if (!next) return
    e.preventDefault()
    next.focus()
  }

  return (
    <span className="ud-pick" onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className={`ghost-btn ud-sel ${className}`.trim()}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={name}
        onClick={() => setOpenMenu(open ? null : id)}
      >
        {label}
        <Caret />
      </button>
      <div
        className="ud-menu ud-bar-menu"
        ref={listRef}
        hidden={!open}
        role="group"
        aria-label={name}
        onClick={(e) => {
          if (e.target.closest('[data-close]')) close()
        }}
      >
        {open && children}
      </div>
    </span>
  )
}

/** A picker of one choice among a few, each with a line on what it is for. */
function Choice({ board, id, name, choices, current, prefix = '', onChoose }) {
  return (
    <Picker board={board} id={id} name={`${name}: ${current.name}`} label={`${prefix}${current.name}`}>
      {choices.map((c) => (
        <button key={c.id} type="button" data-close aria-pressed={c.id === current.id} onClick={() => onChoose(c.id)}>
          <span className="ud-menu-name">{c.name}</span>
          <span className="ud-menu-note">{c.note}</span>
        </button>
      ))}
    </Picker>
  )
}

/**
 * The colour scheme, as a row of swatches: one press recolours the whole
 * page, and the choice is remembered in this browser (lib/colourScheme.js). A
 * radio group, since exactly one is always on.
 */
function Colours() {
  // Put on <html> in the press itself, not in an effect: Done pressed in
  // the same moment unmounts the bar before an effect of it would run.
  const [scheme, setScheme] = useStoredState(SCHEME_KEY, DEFAULT_SCHEME, isScheme)
  const choose = (id) => {
    applyScheme(id)
    setScheme(id)
  }
  return (
    <span className="ud-editbar-colours" role="radiogroup" aria-label="Colours">
      <span className="ud-editbar-colours-label" aria-hidden="true">Colours</span>
      {SCHEMES.map((p) => (
        <button
          key={p.id}
          type="button"
          role="radio"
          aria-checked={p.id === scheme}
          aria-label={p.label}
          title={p.label}
          className={`ud-swatch${p.id === scheme ? ' is-on' : ''}`}
          style={{ '--swatch': p.swatch }}
          onClick={() => choose(p.id)}
        />
      ))}
    </span>
  )
}
