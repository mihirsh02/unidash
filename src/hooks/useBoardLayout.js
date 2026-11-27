import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { readStored, writeStored } from '../lib/storage.js'
import { CHART_DEFAULT, isChartView, sanitizeLayout } from '../lib/views.js'
import {
  NETWORK,
  OVERVIEW,
  SERVER_PAGE,
  inPageOrder,
  labelOf,
  positionOf,
  reorder,
  resize,
  step,
  toggleHidden,
  withSpan,
  withHeight,
  withView,
} from '../lib/board.js'
import useStoredState from './useStoredState.js'

// ---------------------------------------------------------------------------
// The boards' layouts, held in React.
// ---------------------------------------------------------------------------
// Three boards, one provider: the overview's panels, the widgets of a
// server's page, and the network side's overview (lib/board.js SCOPES). Each
// has its own layout, stored under its own key, its own count of the panels
// on screen and its own undo history; what they share is edit mode, the one
// open picker and the drag in progress, because only one page is on screen
// at a time.
//
// A page names each panel with a <BoardSlot> and the board it belongs to;
// each panel's root is a <BoardPanel>, or a <BoardWidget> around a section
// that is not one, and that draws the panel's strip and toolbar
// (components/BoardPanel.jsx). The rail's menu and checklist
// (components/BoardControls.jsx) and the edit bar (components/EditBar.jsx)
// read and write the same state.
//
// What still goes onto <html> is page-wide and read by fleet.css:
//
//   data-ud-board     'on' | 'off'     the six-column board, or stacked panels
//   data-ud-align     'rows' | 'free'  equal-height rows on the board
//                                      (each of the two overviews has its own
//                                      pair; these are the one on screen's)
//   data-ud-charts    a CHART_VIEWS id  how the server page lays out its charts
//   data-ud-edit      'on' | 'off'     the edit bar and the panels' strips
//   data-ud-overview  'on' | 'off'     whether any panel of either overview is on the page
//   data-ud-detail    'on' | 'off'     whether any server-page widget is
//
// <html> is outside React's tree, so setting attributes on it is not patching
// anything React renders. Layout effects rather than plain effects, so a
// panel's first frame is already on the grid: an effect runs after paint, and
// the page would draw stacked and then jump.
// ---------------------------------------------------------------------------

const BoardContext = createContext(null)
const SlotContext = createContext(null)

const isOnOff = (v) => v === 'on' || v === 'off'
const isAlign = (v) => v === 'free' || v === 'rows'

function useHtmlAttr(name, value) {
  useLayoutEffect(() => {
    document.documentElement.setAttribute(`data-${name}`, value)
  }, [name, value])
}

/**
 * One board's layout, the panels it has on the page, and what edits it.
 *
 * @param scope     lib/board.js OVERVIEW, SERVER_PAGE or NETWORK
 * @param edit      whether this board is the one being edited
 * @param settings  the page-wide switches this board's edit bar holds, as
 *                  `{ value, apply, defaults }`: they are part of what Undo
 *                  and Reset put back
 * @param setSaid   the edit bar's live region
 */
function useScopeBoard(scope, edit, settings, setSaid) {
  // { [panelKey]: { span, order, view, hidden } }. Cleaned on the way in, not
  // just vetted: a hand-edited or half-written entry (a span of "wide", an
  // order of null) would otherwise reach the grid as a custom property and
  // put a panel nowhere.
  const [layout, setLayout] = useState(() =>
    sanitizeLayout(readStored(scope.storageKey, {}), scope.spans, scope.pinned)
  )
  useEffect(() => writeStored(scope.storageKey, layout), [scope.storageKey, layout])
  // The layout as of the last change, which the render may not have caught up
  // with: two changes in one task - a script's two clicks, a test's - would
  // otherwise both start from the same render's layout, and the second would
  // quietly undo the first. Every write goes through commit(), so this is
  // always the state's newest value.
  const latest = useRef(layout)
  const commit = (next) => {
    latest.current = next
    setLayout(next)
  }

  // Which panels are on the page right now, counted, because one key can be
  // drawn by two elements at once - a panel and the crash notice that replaces
  // it - and one unmounting must not take the other off the list. The set depends on the
  // fleet - no Updates panel on a Linux-only fleet - so it is reported by the
  // panels rather than assumed.
  const [mounted, setMounted] = useState({})
  const register = useCallback((key) => {
    setMounted((m) => ({ ...m, [key]: (m[key] || 0) + 1 }))
    return () =>
      setMounted((m) => {
        const next = { ...m }
        if (next[key] > 1) next[key] -= 1
        else delete next[key]
        return next
      })
  }, [])
  const present = useMemo(() => inPageOrder(Object.keys(mounted), scope), [mounted, scope])
  // What the order is kept over. The overview's panels are the ones on the
  // page: the fleet decides them (no Updates on a Linux-only fleet), and the
  // page is one page. A server page ranks ALL its widgets, drawn or not: one
  // layout serves every server, and ranking only the widgets a server happens
  // to draw - no Databases here, no Top processes there - put the same saved
  // order in different places on different servers.
  const keys = useMemo(() => (scope.slots ? [...scope.defaultOrder] : present), [scope, present])

  // Undo's memory: the layout and switches as they were before each change,
  // for this editing session only. In memory, not stored - a history that
  // outlived the session would undo into an arrangement nobody remembers
  // making - and emptied whenever editing starts or stops.
  const [history, setHistory] = useState([])
  const [wasEditing, setWasEditing] = useState(edit)
  if (wasEditing !== edit) {
    setWasEditing(edit)
    setHistory([])
  }

  const remember = (was = latest.current) => {
    if (edit) setHistory((h) => [...h, { layout: was, settings: settings.value }])
  }
  // A change that changes nothing is not remembered, so Undo never spends a
  // press on a move past the end of the row.
  const change = (fn) => {
    const prev = latest.current
    const next = fn(prev)
    if (next === prev) return next
    remember(prev)
    commit(next)
    return next
  }

  const move = (key, delta) => {
    const prev = latest.current
    const next = change((l) => step(l, keys, key, delta, scope, present))
    // Said aloud (the edit bar's live region): the arrow keys leave focus on
    // the panel's Drag button, so nothing else says the panel moved, or where.
    if (next !== prev) {
      const { at, of } = positionOf(next, keys, key, scope, present)
      setSaid(`${labelOf(key, scope)}, ${at} of ${of}`)
    }
  }

  return {
    scope,
    layout,
    keys,
    present,
    register,
    edit,
    move,
    moveTo: (from, to) => change((prev) => reorder(prev, keys, from, to, scope)),
    widen: (key, delta) => change((prev) => resize(prev, key, delta, scope)),
    setSpan: (key, span) => change((prev) => withSpan(prev, key, span, scope)),
    setHeight: (key, height) => change((prev) => withHeight(prev, key, height)),
    setView: (key, view) => change((prev) => withView(prev, key, view)),
    toggleHidden: (key) => change((prev) => toggleHidden(prev, key, scope)),
    /** One of the edit bar's switches, remembered like a layout change. */
    setSetting: (name, value) => {
      if (settings.value[name] === value) return
      remember()
      settings.apply({ ...settings.value, [name]: value })
    },
    canUndo: history.length > 0,
    undo: () => {
      if (!history.length) return
      const last = history[history.length - 1]
      setHistory((h) => h.slice(0, -1))
      commit(last.layout)
      settings.apply(last.settings)
    },
    /** This board's defaults, layout and switches - itself a step Undo takes back. */
    reset: () => {
      const same =
        Object.keys(latest.current).length === 0 &&
        Object.entries(settings.defaults).every(([k, v]) => settings.value[k] === v)
      if (same) return
      remember()
      commit({})
      settings.apply(settings.defaults)
    },
  }
}

export function BoardLayoutProvider({ children }) {
  const [board, setBoard] = useStoredState('board', 'on', isOnOff)
  // Equal-height rows by default: the default layout pairs Servers with
  // Active alerts and Targets with Services, and each pair reads as one band
  // only when the two end on the same line.
  const [align, setAlign] = useStoredState('align', 'rows', isAlign)
  const [charts, setCharts] = useStoredState('charts', CHART_DEFAULT, isChartView)
  // The network overview's own pair, so that stacking one side's panels does
  // not stack the other's.
  const [netBoard, setNetBoard] = useStoredState('networkBoard', 'on', isOnOff)
  const [netAlign, setNetAlign] = useStoredState('networkAlign', 'rows', isAlign)
  // Which board is being edited: 'overview', 'server', 'network' or null. One
  // at a time, because one page is on screen at a time.
  const [editing, setEditing] = useState(null)
  // What the last keyboard move said, for the edit bar's live region.
  const [said, setSaid] = useState('')

  const overview = useScopeBoard(
    OVERVIEW,
    editing === OVERVIEW.id,
    {
      value: { board, align },
      apply: (v) => {
        setBoard(v.board)
        setAlign(v.align)
      },
      defaults: { board: 'on', align: 'rows' },
    },
    setSaid
  )
  const server = useScopeBoard(
    SERVER_PAGE,
    editing === SERVER_PAGE.id,
    {
      value: { charts },
      apply: (v) => setCharts(v.charts),
      defaults: { charts: CHART_DEFAULT },
    },
    setSaid
  )
  const network = useScopeBoard(
    NETWORK,
    editing === NETWORK.id,
    {
      value: { board: netBoard, align: netAlign },
      apply: (v) => {
        setNetBoard(v.board)
        setNetAlign(v.align)
      },
      defaults: { board: 'on', align: 'rows' },
    },
    setSaid
  )

  // `?view=table` forces a view for this load (lib/board.js viewOf).
  const [forcedView] = useState(() => new URLSearchParams(window.location.search).get('view'))

  // One picker open at a time, wherever it was opened from - a panel's view
  // picker or one of the edit bar's; the panel a drag is over, so the line
  // can be cleared from wherever the drag ends; and the panel being dragged,
  // because a dragover cannot read what it carries, and the line has to know
  // which side of the panel under it the dragged one will land.
  const [openMenu, setOpenMenu] = useState(null)
  const [dropKey, setDropKey] = useState(null)
  const [dragKey, setDragKey] = useState(null)

  // A click anywhere else closes an open picker, and so does Escape when focus
  // is not in it (a mouse opened it and the pointer moved on). The toolbar
  // stops its own clicks and keys, so these only hear the rest of the page.
  useEffect(() => {
    if (openMenu == null) return undefined
    const ac = new AbortController()
    const close = () => setOpenMenu(null)
    document.addEventListener('click', close, { signal: ac.signal })
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') close()
      },
      { signal: ac.signal }
    )
    return () => ac.abort()
  }, [openMenu])

  // The two overviews share the stylesheet's board, each with its own
  // switches; whichever has panels on the page is the one they describe.
  const onNetwork = network.present.length > 0
  useHtmlAttr('ud-board', onNetwork ? netBoard : board)
  useHtmlAttr('ud-align', onNetwork ? netAlign : align)
  useHtmlAttr('ud-charts', charts)
  useHtmlAttr('ud-edit', editing ? 'on' : 'off')
  // The board turns `.content` into a grid, which is only right while an
  // overview is the page on screen - the detail page and PromQL put their own
  // things in there.
  useHtmlAttr('ud-overview', overview.present.length || onNetwork ? 'on' : 'off')
  // A server's page turns its own body into one, for the same reason.
  useHtmlAttr('ud-detail', server.present.length ? 'on' : 'off')

  const stopEditing = useCallback(() => setEditing(null), [])
  const common = {
    forcedView,
    board,
    align,
    charts,
    editing,
    startEdit: setEditing,
    stopEditing,
    openMenu,
    setOpenMenu,
    dropKey,
    setDropKey,
    dragKey,
    setDragKey,
    said,
  }
  // Each board's own `setEdit`, so a caller that knows one board switches it
  // the way it always has: true, false, or a function of whether it is on.
  const withEdit = (scoped) => ({
    ...common,
    ...scoped,
    setEdit: (v) =>
      setEditing((prev) => {
        const on = typeof v === 'function' ? v(prev === scoped.scope.id) : v
        if (on) return scoped.scope.id
        return prev === scoped.scope.id ? null : prev
      }),
  })
  const value = {
    overview: withEdit(overview),
    server: withEdit(server),
    network: { ...withEdit(network), board: netBoard, align: netAlign },
  }
  // createElement rather than JSX: this module is a .js file, like the other
  // providers in hooks/.
  return createElement(BoardContext.Provider, { value }, children)
}

/**
 * A board's state and actions, or null outside a BoardLayoutProvider.
 *
 * @param scopeId  'overview', 'server' or 'network'; by default the board of the slot
 *                 this is called inside, and the overview outside any slot
 */
export default function useBoardLayout(scopeId) {
  const boards = useContext(BoardContext)
  const slot = useContext(SlotContext)
  if (!boards) return null
  return boards[scopeId ?? slot?.scope ?? OVERVIEW.id] ?? null
}

/**
 * Names the board panel drawn inside it, and the board it is on. Renders no
 * element of its own, so the board's `display: contents` flattening sees
 * exactly the DOM it did. Around the PanelBoundary rather than inside, so a
 * panel that crashed keeps its key - and its place and width - while it says
 * so.
 *
 * An id of null means "not on a board": inside a BoardWidget, the section it
 * wraps is drawn as the plain panel it is.
 */
export function BoardSlot({ id, scope = OVERVIEW.id, children }) {
  return createElement(SlotContext.Provider, { value: { id, scope } }, children)
}

/** The slot's `{ id, scope }`, or null when this panel is not on a board. */
export function useBoardSlot() {
  const slot = useContext(SlotContext)
  return slot?.id ? slot : null
}
