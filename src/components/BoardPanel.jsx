import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import useBoardLayout, { BoardSlot, useBoardSlot } from '../hooks/useBoardLayout'
import { HEIGHTS, HEIGHT_LABEL, HEIGHT_NAME, SPAN_LABEL, SPAN_NAME, hasViews, heightOf, hiddenOf, labelOf, placeOf, sortedKeys, spanOf, viewOf } from '../lib/board'
import { viewName, viewsFor } from '../lib/views'

// ---------------------------------------------------------------------------
// A panel's root element, and its controls, when the panel is on a board.
// ---------------------------------------------------------------------------
// Each overview panel renders this in place of its own `<section>`. Inside a
// <BoardSlot> under a BoardLayoutProvider it is a board item: its width,
// place, view and hidden flag are attributes React renders from the layout,
// and its controls are children React renders with it. Anywhere else - a
// component test, a panel reused off the overview - it is the plain section
// it replaced, so nothing changes for a caller that knows nothing of boards.
//
// A server page's widgets are sections other pages draw too (the alert
// history, the thresholds form), so rather than each becoming a BoardPanel
// they are wrapped in a <BoardWidget>: the wrapper is the board item, and the
// section inside is drawn exactly as it was.
//
// The controls are two things:
//
//   the strip     while editing, a row inside the panel, above its heading:
//                 Drag, Width, the view picker and Hide, in words
//   the toolbar   otherwise, the view picker alone, floating on the panel's
//                 top edge on hover - it only changes how a panel draws
//                 itself, so it is not kept behind edit mode
// ---------------------------------------------------------------------------

/**
 * `tools`: more pickers for the floating toolbar, before the view picker -
 * the Servers panel's Group (FleetOverview.jsx), built with PanelPicker so it
 * looks and behaves like the view picker beside it. Outside a board there is
 * no toolbar, and they are not drawn.
 */
export default function BoardPanel({ className, children, tools = null, ...rest }) {
  const slot = useBoardSlot()
  const board = useBoardLayout(slot?.scope)
  if (!board || !slot) {
    return (
      <section className={className} {...rest}>
        {children}
      </section>
    )
  }
  return (
    <BoardSection as="section" board={board} panelKey={slot.id} className={className} tools={tools} {...rest}>
      {children}
    </BoardSection>
  )
}

/**
 * A server page's widget: the board item around one of its sections.
 *
 * Outside a board it is nothing at all - the section is rendered bare, as the
 * page always drew it. On one it is a wrapper and a body: the body is what
 * says whether the section drew anything (DatabasePanel and Top processes
 * draw nothing on a machine that has none), so an empty widget can take no
 * row, and no gap, when it is not being edited (fleet.css .ud-slot).
 *
 * The slot is reset inside, so a crash notice the section's own
 * PanelBoundary draws is the plain panel it would be anywhere else, not a
 * second board item nested in this one.
 */
export function BoardWidget({ id, children }) {
  return (
    <BoardSlot id={id} scope="server">
      <WidgetSlot id={id}>{children}</WidgetSlot>
    </BoardSlot>
  )
}

function WidgetSlot({ id, children }) {
  const board = useBoardLayout('server')
  if (!board) return children
  return (
    <BoardSection
      as="div"
      board={board}
      panelKey={id}
      // While editing, the wrapper is the panel's frame - the strip sits
      // inside it, above the section - and the section inside gives up its
      // own (fleet.css). Outside, it is a box with no look at all.
      className={board.edit ? 'ud-slot panel' : 'ud-slot'}
    >
      <div className="ud-slot-body">
        <BoardSlot id={null} scope="server">
          {children}
        </BoardSlot>
      </div>
    </BoardSection>
  )
}

function BoardSection({ as: Tag, board, panelKey, className, children, tools = null, ...rest }) {
  const { scope, layout, keys, forcedView, register, openMenu, dropKey, setDropKey, dragKey, setDragKey, moveTo, edit } =
    board

  // On the Widgets list, and in the board's page order, for as long as it is
  // drawn. A layout effect, so the panel is counted before the first paint.
  useLayoutEffect(() => register(panelKey), [register, panelKey])

  // Draggable only from a press on the panel itself - its heading, its body,
  // or the Drag button - and never from the strip's other controls, where a
  // twitch of the mouse on a width button would pick the whole panel up.
  const [armed, setArmed] = useState(false)
  const [dragging, setDragging] = useState(false)

  const endDrag = () => {
    setArmed(false)
    setDragging(false)
    setDropKey(null)
    setDragKey(null)
  }

  // Which side of this panel the dragged one lands on, for the drop line:
  // reorder() puts a panel coming from later BEFORE the one it is dropped on,
  // and one coming from earlier after it.
  let side
  if (dropKey === panelKey && dragKey && dragKey !== panelKey) {
    const sorted = sortedKeys(layout, keys, scope)
    side = sorted.indexOf(dragKey) > sorted.indexOf(panelKey) ? 'before' : 'after'
  }

  const classes = [
    className,
    // Lifts this panel over the ones after it while its picker is open: the
    // panels are positioned siblings and a later one paints over an earlier
    // one's menu, whatever z-index the menu asks for.
    openMenu === panelKey && 'ud-open',
    dragging && 'ud-dragging',
    dropKey === panelKey && 'ud-drop',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <Tag
      {...rest}
      className={classes}
      style={{
        '--ud-span': String(spanOf(layout, panelKey, scope)),
        '--ud-order': String(placeOf(layout, keys, panelKey, scope)),
      }}
      data-ud-key={panelKey}
      // The span again, as an attribute the stylesheet can select on: a
      // narrow board widens a third or two-thirds panel to a half without
      // touching the reader's layout (fleet.css, @container udboard).
      data-ud-span={spanOf(layout, panelKey, scope)}
      data-ud-height={heightOf(layout, panelKey)}
      data-ud-view={viewOf(layout, panelKey, forcedView, scope)}
      // An attribute the stylesheet hides, rather than not rendering the
      // panel: a hidden panel keeps its data warm and comes back instantly.
      data-ud-hidden={hiddenOf(layout, panelKey, scope) ? '' : undefined}
      data-ud-drop={side}
      draggable={edit && armed}
      onMouseDown={(e) => {
        if (!edit) return
        const control = e.target.closest?.('button, input, select, .ud-menu')
        setArmed(!control || control.classList.contains('ud-drag'))
      }}
      onMouseUp={() => setArmed(false)}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', panelKey)
        setDragging(true)
        setDragKey(panelKey)
      }}
      onDragEnd={endDrag}
      onDragOver={(e) => {
        // Only a panel of this board: text dragged in from elsewhere, or a
        // panel of the other board, has nowhere here to land.
        if (!dragKey || !keys.includes(dragKey)) return
        e.preventDefault()
        setDropKey(panelKey)
      }}
      onDragLeave={() => {
        if (dropKey === panelKey) setDropKey(null)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDropKey(null)
        const from = e.dataTransfer.getData('text/plain')
        if (from && from !== panelKey) moveTo(from, panelKey)
      }}
    >
      {edit && <PanelStrip board={board} panelKey={panelKey} />}
      {children}
      {!edit && (hasViews(panelKey, scope) || tools) && <PanelTools board={board} panelKey={panelKey} tools={tools} />}
    </Tag>
  )
}

/**
 * The strip, while editing: every control a panel has, in words.
 *
 * The first child of the panel, in flow, so it takes a row above the heading
 * rather than covering it and wraps at a phone's width with everything else.
 * Every control is named for a screen reader with the panel's own name, since
 * "Hide" or "Half" alone does not say which of five panels it acts on.
 */
function PanelStrip({ board, panelKey }) {
  const { scope, layout, move, setSpan, setHeight, toggleHidden, setOpenMenu } = board
  const label = labelOf(panelKey, scope)
  const span = spanOf(layout, panelKey, scope)

  const onDragKey = (e) => {
    const delta = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key]
    if (!delta) return
    // The page would scroll on the same keys.
    e.preventDefault()
    move(panelKey, delta)
  }

  return (
    // The panel underneath is a live part of the app; no click on the strip
    // should reach it - nor the page-wide listener that closes a picker.
    // A click on anything but the view picker still closes whichever is open.
    <div
      className="ud-strip"
      role="group"
      aria-label={`Layout of ${label}`}
      onClick={(e) => {
        e.stopPropagation()
        if (!e.target.closest('.ud-view-pick')) setOpenMenu(null)
      }}
    >
      <button
        type="button"
        className="ghost-btn ud-drag"
        aria-label={`Move ${label}: drag the panel, or press the arrow keys`}
        aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
        title="Drag to move, or focus and press the arrow keys"
        onKeyDown={onDragKey}
      >
        <span aria-hidden="true">⠿</span> Drag
      </button>
      {/* A touch screen has no drag here and no arrow keys, so it gets the
          two steps as buttons (fleet.css shows them on a coarse pointer
          only). */}
      <span className="ud-steps">
        <button type="button" className="ghost-btn" aria-label={`Move ${label} earlier`} onClick={() => move(panelKey, -1)}>
          ↑
        </button>
        <button type="button" className="ghost-btn" aria-label={`Move ${label} later`} onClick={() => move(panelKey, 1)}>
          ↓
        </button>
      </span>
      <span className="ud-strip-lab" aria-hidden="true">
        Width
      </span>
      <span className="ud-width" role="group" aria-label={`Width of ${label}`}>
        {scope.spans.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={span === s}
            aria-label={SPAN_NAME[s]}
            title={SPAN_NAME[s]}
            onClick={() => setSpan(panelKey, s)}
          >
            {SPAN_LABEL[s]}
          </button>
        ))}
      </span>
      <span className="ud-strip-lab" aria-hidden="true">
        Height
      </span>
      <span className="ud-height" role="group" aria-label={`Height of ${label}`}>
        {HEIGHTS.map((h) => (
          <button
            key={h}
            type="button"
            aria-pressed={heightOf(layout, panelKey) === h}
            aria-label={HEIGHT_NAME[h]}
            title={HEIGHT_NAME[h]}
            onClick={() => setHeight(panelKey, h)}
          >
            {HEIGHT_LABEL[h]}
          </button>
        ))}
      </span>
      <span className="ud-strip-gap" />
      {hasViews(panelKey, scope) && <ViewPicker board={board} panelKey={panelKey} labelled />}
      {/* Pinned panels (Active alerts, Servers) are how the page says
          something is wrong; they have no Hide (views.js PINNED_PANELS). */}
      {!scope.pinned(panelKey) && (
        <button
          type="button"
          className="ghost-btn ud-hide"
          aria-label={`Hide ${label}`}
          onClick={() => {
            toggleHidden(panelKey)
            // The button is about to vanish with its panel; the Widgets
            // picker is where the panel comes back from.
            document.querySelector('.ud-editbar-widgets')?.focus()
          }}
        >
          Hide
        </button>
      )}
    </div>
  )
}

/**
 * The toolbar outside edit mode: the view picker, floating on the panel's top
 * edge while the panel is hovered or the picker has focus.
 *
 * The last child of the PANEL, positioned absolutely, never inside the
 * panel's head: `.panel-head` is `justify-content: space-between`, so a third
 * child there pushes the head's own tallies into the middle of the row.
 */
function PanelTools({ board, panelKey, tools = null }) {
  return (
    // The panel underneath is a live part of the app; no click on this bar
    // should reach it - nor the page-wide listener that closes the picker.
    <div className="ud-tools" onClick={(e) => e.stopPropagation()}>
      {tools}
      {hasViews(panelKey, board.scope) && <ViewPicker board={board} panelKey={panelKey} />}
    </div>
  )
}

/**
 * A pill in a panel's floating toolbar and the short menu it opens: one
 * choice among a few, like the view picker. `id` keeps its menu apart from
 * the view picker's (the board opens one menu at a time).
 *
 * @param options   [{ id, name, note? }]
 */
export function PanelPicker({ id, mark, label, title, options, current, onChoose }) {
  const board = useBoardLayout()
  const { openMenu, setOpenMenu } = board || {}
  const open = openMenu === id
  const btn = useRef(null)
  const menuRef = useRef(null)
  useEffect(() => {
    if (!open) return
    const menu = menuRef.current
    ;(menu?.querySelector('button[aria-pressed="true"]') || menu?.querySelector('button'))?.focus()
  }, [open])
  if (!board) return null
  const close = () => setOpenMenu(null)
  const onKeyDown = (e) => {
    if (e.key === 'Escape' && open) {
      e.stopPropagation()
      close()
      btn.current?.focus()
      return
    }
    if (!menuRef.current?.contains(e.target)) return
    const list = Array.from(menuRef.current.querySelectorAll('button'))
    const i = list.indexOf(e.target.closest('button'))
    const next =
      e.key === 'ArrowDown' ? list[(i + 1) % list.length]
        : e.key === 'ArrowUp' ? list[(i - 1 + list.length) % list.length]
          : e.key === 'Home' ? list[0]
            : e.key === 'End' ? list[list.length - 1]
              : null
    if (e.key === 'Tab') close()
    if (!next) return
    e.preventDefault()
    e.stopPropagation()
    next.focus()
  }
  const chosen = options.find((o) => o.id === current) || options[0]
  return (
    <span className="ud-view-pick" onKeyDown={onKeyDown}>
      <button
        ref={btn}
        type="button"
        className="ud-view-btn"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={`${label}: ${chosen.name}`}
        title={title}
        onClick={() => setOpenMenu(open ? null : id)}
      >
        {mark} <span className="ud-view-lab">{chosen.name}</span>
      </button>
      <div className="ud-menu ud-menu--plain" ref={menuRef} hidden={!open}>
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            aria-pressed={o.id === chosen.id}
            onClick={() => {
              onChoose(o.id)
              close()
              btn.current?.focus()
            }}
          >
            <span className="ud-menu-name">{o.name}</span>
            {o.note && <span className="ud-menu-note">{o.note}</span>}
          </button>
        ))}
      </div>
    </span>
  )
}

/** A panel's view picker: a button and the catalogue it opens. */
function ViewPicker({ board, panelKey, labelled = false }) {
  const { layout, forcedView, openMenu, setOpenMenu, setView, scope } = board
  const open = openMenu === panelKey
  const current = viewOf(layout, panelKey, forcedView, scope)
  const viewBtn = useRef(null)
  const menuRef = useRef(null)

  const items = () => Array.from(menuRef.current?.querySelectorAll('button') ?? [])
  const focusCurrent = () =>
    (menuRef.current?.querySelector('button[aria-pressed="true"]') || items()[0])?.focus()

  // Onto the view in use when the picker opens, so the arrow keys start from
  // where the reader is.
  useEffect(() => {
    if (!open) return
    const menu = menuRef.current
    ;(menu?.querySelector('button[aria-pressed="true"]') || menu?.querySelector('button'))?.focus()
  }, [open])

  const close = () => setOpenMenu(null)

  const onKeyDown = (e) => {
    // Stopped here so the keys do not also reach the panel underneath, which
    // is a live part of the app - nor end edit mode, which Escape does when
    // no picker is open.
    if (e.key === 'Escape' && open) {
      e.stopPropagation()
      close()
      viewBtn.current?.focus()
      return
    }
    if (e.target === viewBtn.current && e.key === 'ArrowDown') {
      e.preventDefault()
      e.stopPropagation()
      if (open) focusCurrent()
      else setOpenMenu(panelKey)
      return
    }
    if (!menuRef.current?.contains(e.target)) return
    const list = items()
    const i = list.indexOf(e.target.closest('button'))
    let next = null
    if (e.key === 'ArrowDown') next = list[(i + 1) % list.length]
    else if (e.key === 'ArrowUp') next = list[(i - 1 + list.length) % list.length]
    else if (e.key === 'Home') next = list[0]
    else if (e.key === 'End') next = list[list.length - 1]
    else if (e.key === 'Tab') {
      // Leaving the menu closes it rather than stranding it open behind the
      // focus.
      close()
      return
    }
    if (!next) return
    e.preventDefault()
    e.stopPropagation()
    next.focus()
  }

  const name = viewName(panelKey, current)
  return (
    <span className="ud-view-pick" onKeyDown={onKeyDown}>
      <button
        ref={viewBtn}
        type="button"
        className={labelled ? 'ghost-btn ud-sel ud-view-btn' : 'ud-view-btn'}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={labelled ? `View of ${labelOf(panelKey, scope)}: ${name}` : undefined}
        title="How this panel draws its contents"
        onClick={() => setOpenMenu(open ? null : panelKey)}
      >
        {labelled ? (
          <>
            View: {name}
            <Caret />
          </>
        ) : (
          <>
            ▦ <span className="ud-view-lab">{name}</span>
          </>
        )}
      </button>
      <div className="ud-menu" ref={menuRef} hidden={!open}>
        {viewsFor(panelKey).map((v) => (
          <button
            key={v.id}
            type="button"
            aria-pressed={v.id === current}
            onClick={() => {
              setView(panelKey, v.id)
              close()
              // The item just picked is hidden now; focus left on it is lost.
              viewBtn.current?.focus()
            }}
          >
            <span className="ud-menu-key">{v.key}</span>
            <span className="ud-menu-name">{v.name}</span>
            <span className="ud-menu-note">{v.note}</span>
          </button>
        ))}
      </div>
    </span>
  )
}

/** The small down-pointing mark a picker's button ends in. */
export function Caret() {
  return (
    <svg className="ud-caret" viewBox="0 0 10 6" width="9" height="6" aria-hidden="true">
      <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
