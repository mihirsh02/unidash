// ---------------------------------------------------------------------------
// The board's layout, as data and pure functions.
// ---------------------------------------------------------------------------
// The layout is `{ [panelKey]: { span, order, view, hidden } }`, cleaned on
// the way in by sanitizeLayout (views.js). Everything that changes it is here
// and returns a new object, so the provider (hooks/useBoardLayout.js) is only
// state and wiring, and the arithmetic - which is where every reorder bug so
// far has lived - can be tested without a DOM.
//
// Three boards use it, each a SCOPE below with its own panels, defaults and
// stored layout: the overview, the widgets of a server's page, and the
// network side's overview. Every function takes the scope last and defaults
// to the overview, the board all of this was first written for.
// ---------------------------------------------------------------------------

import { DEFAULT_ORDER, DEFAULT_SPAN, FALLBACK_SPAN, HEIGHTS, defaultView, isPinned, isView } from './views.js'

/** The widths the overview offers, in sixths of the row. */
const SPANS = [2, 3, 4, 6]
/** What a width is called on the panel's strip, and to a screen reader. */
export const SPAN_LABEL = { 2: '⅓', 3: '½', 4: '⅔', 6: 'Full' }
export const SPAN_NAME = { 2: 'A third', 3: 'Half', 4: 'Two thirds', 6: 'Full width' }
/** The heights every board offers, fixed and scrolling inside (fleet.css).
    M, the default, shows seven active alerts; the others are sized from it. */
export { HEIGHTS }
export const HEIGHT_LABEL = { s: 'S', m: 'M', l: 'L', xl: 'XL' }
export const HEIGHT_NAME = { s: 'Short', m: 'Medium', l: 'Tall', xl: 'Tallest' }

/** The board a page arranges, or null on a page with none. */
export const boardScopeOf = (view) =>
  view === 'fleet' ? 'overview' : view === 'network' ? 'network' : view === 'server' ? 'server' : null

/**
 * Every panel the overview can hold, in the order it renders them, with the
 * name the Widgets list shows.
 *
 * Named here rather than read from each panel's heading. The Servers title
 * carries a live tally - "Servers 5 of 12" with a filter on - and a label or
 * key taken from the text moved whenever the fleet or the filter did. The
 * order is the app's own: a panel with no saved place sorts where it is drawn.
 */
export const BOARD_PANELS = Object.freeze([
  { key: 'alerts', label: 'Active alerts' },
  { key: 'servers', label: 'Servers' },
  { key: 'targets', label: 'Targets' },
  { key: 'services', label: 'Services' },
  { key: 'updates', label: 'Updates' },
  { key: 'signed-in', label: 'Signed in now' },
])

/**
 * The sections of a server's page that can be hidden, moved and resized, in
 * the order the page draws them. Named here for the same reason as the
 * overview's: Top processes is titled "Top services" on Windows, and a
 * heading is not an identity. The header, the stat cards, the findings row,
 * Interfaces and the charts are not on this list: they are what the page is,
 * and they stay where they are.
 *
 * Events is a network device's only (its traps and syslog,
 * DeviceEventsPanel.jsx), drawn just under Interfaces, which it explains. A
 * server's page ranks it like the rest and simply does not draw it, as a
 * machine without databases does not draw that one.
 */
const SERVER_WIDGETS = Object.freeze([
  { key: 'availability', label: 'Availability' },
  { key: 'events', label: 'Events' },
  { key: 'addresses', label: 'Addresses' },
  { key: 'activity', label: 'Activity' },
  { key: 'processes', label: 'Top processes' },
  // The reference panels last, at the foot of the page: alert history, then
  // databases, then the thresholds.
  { key: 'history', label: 'Alert history' },
  { key: 'databases', label: 'Databases' },
  { key: 'thresholds', label: 'Alert thresholds' },
])

/**
 * Where each widget sits among the server page's fixed sections, as the CSS
 * `order` it is drawn at (fleet.css gives the fixed ones theirs: stat cards
 * 0, findings 20, Interfaces 30, charts 50).
 *
 * The widgets are not one block on that page. Availability is above the
 * findings row; Top processes, Alert history, Databases and Alert thresholds
 * below the charts; the rest between - and a
 * layout nobody has touched has to draw exactly that. So a widget's place is
 * a SLOT: the page keeps these seven positions, and the reader's order decides
 * which widget fills which. Moving Top processes first puts it where
 * Availability was, above the findings, and Availability moves down a slot.
 */
const SERVER_SLOTS = Object.freeze({
  availability: 10,
  // Between Interfaces (30) and Addresses: the port list, then what the
  // device said about its ports.
  events: 35,
  addresses: 40,
  // Who signed in and what they did (ActivityPanel.jsx): admins and the
  // server's moderators, on a Linux or Windows machine; for anyone else not
  // drawn at all.
  activity: 41,
  processes: 60,
  history: 61,
  databases: 62,
  thresholds: 63,
})

/**
 * @typedef {object} Scope
 * @property {string} id           which board: 'overview' | 'server'
 * @property {string} storageKey   where its layout is kept (lib/storage.js)
 * @property {readonly {key: string, label: string}[]} panels  in page order
 * @property {number[]} spans      the widths it offers
 * @property {Record<string, number>} defaultSpan
 * @property {number} fallbackSpan a panel's width when defaultSpan omits it
 * @property {readonly string[]} defaultOrder
 * @property {(key: string) => boolean} pinned  panels that cannot be hidden
 * @property {boolean | ((key: string) => boolean)} views  whether its panels
 *                                carry a view picker - all or none, or per panel
 * @property {Record<string, number> | null} slots  see SERVER_SLOTS
 */

/** @type {Scope} */
export const OVERVIEW = Object.freeze({
  id: 'overview',
  storageKey: 'layout',
  panels: BOARD_PANELS,
  spans: SPANS,
  defaultSpan: DEFAULT_SPAN,
  fallbackSpan: FALLBACK_SPAN,
  defaultOrder: DEFAULT_ORDER,
  pinned: isPinned,
  views: true,
  slots: null,
})

/**
 * Half or the full row, and nothing between: a server's sections are forms,
 * tables and charts drawn for the page's width, and a third of it is
 * narrower than any of them was written for. Every widget starts full width,
 * which is how the page drew them before there was a board.
 *
 * @type {Scope}
 */
export const SERVER_PAGE = Object.freeze({
  id: 'server',
  // Its own key: one layout for every server's page, and nothing to do with
  // the overview's.
  storageKey: 'serverLayout',
  panels: SERVER_WIDGETS,
  spans: [3, 6],
  defaultSpan: {},
  fallbackSpan: 6,
  defaultOrder: Object.freeze(SERVER_WIDGETS.map((p) => p.key)),
  pinned: () => false,
  views: false,
  slots: SERVER_SLOTS,
})

/**
 * The network side's overview (components/NetworkOverview.jsx), in the order
 * it draws them. The four type panels are drawn only for a type the fleet
 * has, like Updates on the overview.
 */
export const NETWORK_PANELS = Object.freeze([
  { key: 'devices', label: 'Devices' },
  { key: 'alerts', label: 'Active alerts' },
  { key: 'portsDown', label: 'Ports down' },
  { key: 'busiest', label: 'Busiest links' },
  { key: 'errors', label: 'Errors and discards' },
  { key: 'targets', label: 'Targets' },
  { key: 'ups', label: 'UPS' },
  { key: 'pdu', label: 'PDU load' },
  { key: 'sensors', label: 'Environment' },
  { key: 'nas', label: 'NAS storage' },
])

// Devices and Active alerts are how the network side says something is
// wrong, as Servers and Active alerts are on the overview (views.js
// PINNED_PANELS says why that matters).
const NETWORK_PINNED = Object.freeze(['devices', 'alerts'])
// The panels that are the overview's own, drawn the same way here, keep
// their view pickers; the tables written for this page have one way to draw.
const NETWORK_VIEWS = Object.freeze(['devices', 'alerts', 'targets'])

/**
 * The network overview: its own layout under its own key, so arranging one
 * side never moves the other. The drawing it starts from: Devices a third
 * and Active alerts two thirds side by side, as on the overview, then the
 * port tables and Targets half each, then the types' panels.
 *
 * @type {Scope}
 */
export const NETWORK = Object.freeze({
  id: 'network',
  storageKey: 'networkLayout',
  panels: NETWORK_PANELS,
  spans: SPANS,
  defaultSpan: Object.freeze({ devices: 2, alerts: 4 }),
  fallbackSpan: 3,
  defaultOrder: Object.freeze(NETWORK_PANELS.map((p) => p.key)),
  pinned: (key) => NETWORK_PINNED.includes(key),
  views: (key) => NETWORK_VIEWS.includes(key),
  slots: null,
})

export const SCOPES = Object.freeze({ overview: OVERVIEW, server: SERVER_PAGE, network: NETWORK })

/** Does this panel of this board carry a view picker? */
export const hasViews = (key, scope = OVERVIEW) =>
  typeof scope.views === 'function' ? scope.views(key) : Boolean(scope.views)

export const labelOf = (key, scope = OVERVIEW) => scope.panels.find((p) => p.key === key)?.label ?? key

/** The panels on the page, in the order the app draws them. */
export const inPageOrder = (keys, scope = OVERVIEW) =>
  scope.panels.map((p) => p.key).filter((k) => keys.includes(k))

/** The panels on the page, as the Widgets lists name them. */
export const panelsOnPage = (keys, scope = OVERVIEW) => scope.panels.filter((p) => keys.includes(p.key))

/** How many of them are on show. */
export const shownOnPage = (layout, keys, scope = OVERVIEW) =>
  panelsOnPage(keys, scope).filter((p) => !hiddenOf(layout, p.key, scope)).length

export const spanOf = (layout, key, scope = OVERVIEW) =>
  layout[key]?.span ?? scope.defaultSpan[key] ?? scope.fallbackSpan

export const heightOf = (layout, key) => layout[key]?.height ?? 'm'

// A pinned panel is never hidden, whatever the layout says - see PINNED_PANELS.
export const hiddenOf = (layout, key, scope = OVERVIEW) => !scope.pinned(key) && layout[key]?.hidden === true

/**
 * The view a panel draws with. `forced` is the `?view=` query parameter: it
 * makes an arrangement linkable and screenshottable without clicking through
 * five pickers, and it never persists - the pickers still set the saved
 * choice. One parameter covers both catalogues because their ids are
 * disjoint, so `?view=dense` can only mean the list panels. A board whose
 * panels have no views (a server's page) has none to give.
 */
export const viewOf = (layout, key, forced = null, scope = OVERVIEW) => {
  if (!hasViews(key, scope)) return undefined
  if (isView(key, forced)) return forced
  const saved = layout[key]?.view
  return isView(key, saved) ? saved : defaultView(key)
}

// Where a key stands in the default layout; one it does not name, after
// those, where the app drew it.
const defaultRank = (keys, key, scope) => {
  const at = scope.defaultOrder.indexOf(key)
  return at >= 0 ? at : scope.defaultOrder.length + keys.indexOf(key)
}

/**
 * A panel with no saved order sorts where the default layout puts it -
 * ranked among the panels actually on the page, so the numbers stay 0..n-1
 * when one of them (Updates on a Linux-only fleet) is absent.
 */
export const orderOf = (layout, keys, key, scope = OVERVIEW) => {
  const saved = layout[key]?.order
  if (saved != null) return saved
  return [...keys].sort((a, b) => defaultRank(keys, a, scope) - defaultRank(keys, b, scope)).indexOf(key)
}

/** The panels on the page, in the reader's order. */
export const sortedKeys = (layout, keys, scope = OVERVIEW) =>
  [...keys].sort((a, b) => orderOf(layout, keys, a, scope) - orderOf(layout, keys, b, scope))

/**
 * The CSS `order` a panel is drawn at. On the overview that is its order; on
 * a board with slots it is the slot its rank lands in - the n-th widget in
 * the reader's order takes the place the n-th widget on this page is drawn
 * at by default. Ranked over the hidden ones too, so hiding a widget leaves
 * the others where they were.
 */
export function placeOf(layout, keys, key, scope = OVERVIEW) {
  if (!scope.slots) return orderOf(layout, keys, key, scope)
  const rank = sortedKeys(layout, keys, scope).indexOf(key)
  return scope.slots[inPageOrder(keys, scope)[rank]] ?? scope.slots[key] ?? 0
}

/**
 * Move `from` to where `to` currently sits, and renumber everything.
 *
 * An older version wrote an order onto only the two panels involved and left
 * the rest at their default, so they tied and fell back to DOM order -
 * dragging one panel visibly shuffled panels nobody had touched. Assigning a
 * full 0..n-1 sequence is what makes a move affect exactly one panel.
 */
export function reorder(layout, keys, from, to, scope = OVERVIEW) {
  const sorted = sortedKeys(layout, keys, scope)
  const i = sorted.indexOf(from)
  const j = sorted.indexOf(to)
  if (i < 0 || j < 0 || i === j) return layout
  sorted.splice(j, 0, ...sorted.splice(i, 1))
  const next = { ...layout }
  sorted.forEach((k, n) => {
    next[k] = { ...next[k], order: n }
  })
  return next
}

// The panels on show, in the reader's order - and the one being moved, even
// if it is hidden, so it can be found among them. `present`, when given, is
// the panels this page actually draws: a server page ranks all six widgets
// (so one order means the same on every server) but a server without, say,
// databases does not draw that one, and a step onto it would look like a
// press that did nothing.
const shownAround = (layout, keys, key, scope, present) =>
  sortedKeys(layout, keys, scope).filter(
    (k) => k === key || (!hiddenOf(layout, k, scope) && (!present || present.includes(k)))
  )

/**
 * One step earlier (-1) or later (+1), among the panels on show: stepping
 * past a hidden neighbour would look like a press that did nothing.
 */
export function step(layout, keys, key, delta, scope = OVERVIEW, present = null) {
  const shown = shownAround(layout, keys, key, scope, present)
  const to = shown[shown.indexOf(key) + delta]
  return to ? reorder(layout, keys, key, to, scope) : layout
}

/** Where a panel stands among the ones on show, counted from 1. */
export function positionOf(layout, keys, key, scope = OVERVIEW, present = null) {
  const shown = shownAround(layout, keys, key, scope, present)
  return { at: shown.indexOf(key) + 1, of: shown.length }
}

/** One width narrower (-1) or wider (+1), stopping at either end. */
export function resize(layout, key, delta, scope = OVERVIEW) {
  const { spans } = scope
  const i = spans.indexOf(spanOf(layout, key, scope))
  const at = i < 0 ? Math.max(0, spans.indexOf(scope.fallbackSpan)) : i
  const span = spans[Math.max(0, Math.min(spans.length - 1, at + delta))]
  return { ...layout, [key]: { ...layout[key], span } }
}

/** A height chosen outright; the default, M, is not saved. */
export function withHeight(layout, key, height) {
  if (!HEIGHTS.includes(height)) return layout
  const entry = { ...layout[key], height }
  if (height === 'm') delete entry.height
  return { ...layout, [key]: entry }
}

/** A width chosen outright, from the strip's choices. */
export const withSpan = (layout, key, span, scope = OVERVIEW) =>
  scope.spans.includes(span) ? { ...layout, [key]: { ...layout[key], span } } : layout

export const withView = (layout, key, view) => ({ ...layout, [key]: { ...layout[key], view } })

/** Show a hidden panel or hide a shown one; a pinned panel stays put. */
export const toggleHidden = (layout, key, scope = OVERVIEW) =>
  scope.pinned(key) ? layout : { ...layout, [key]: { ...layout[key], hidden: !hiddenOf(layout, key, scope) } }
