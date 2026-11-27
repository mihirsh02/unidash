// ---------------------------------------------------------------------------
// The panel views, as data.
// ---------------------------------------------------------------------------
// A "view" is how a panel draws what it already has. Every one of them is CSS
// over the app's own markup, switched on by a `data-ud-view` attribute the
// board renders onto the panel element (components/BoardPanel.jsx) - no component is rewritten, so the real
// data, the real click targets and the real refresh keep working underneath.
//
// Two catalogues, because the overview holds two shapes of panel:
//
//   SERVER_VIEWS  the Servers panel, which draws cards
//   LIST_VIEWS    Alerts, Targets, Services and Updates, which draw rows
//
// and one more for the server detail page's charts, which is a page-level
// setting rather than a panel's: it is offered on that page's edit bar
// (components/EditBar.jsx), since it arranges nothing on the overview.
// ---------------------------------------------------------------------------

/**
 * @typedef {object} View
 * @property {string} id    the `data-ud-view` value
 * @property {string} key   the letter it was offered under in the proposal
 * @property {string} name  what the picker shows
 * @property {string} note  one line on what it is for
 */

/** @type {View[]} */
const SERVER_VIEWS = [
  {
    // Was 'gallery'. The old 'grid' - 56px rings at a 262px minimum - is gone:
    // its columns kept their count as the panel narrowed, so the cards, not the
    // grid, absorbed every pixel lost and the rings ended up crushed against
    // the card edge. This one is the same cards drawn at a size that survives
    // being resized. The id stays 'grid' so a stored preference still lands
    // somewhere sensible, and a stored 'gallery' now fails isView and falls
    // back here anyway, which is the same place.
    id: 'grid',
    key: 'A',
    name: 'Grid',
    note: 'Large cards whose numbers carry across a room.',
  },
  {
    id: 'compact',
    key: 'B',
    name: 'Compact',
    note: 'Small cards, rings shrunk — twice as many machines per screen.',
  },
  {
    id: 'list',
    key: 'D',
    name: 'List',
    note: 'One row per machine, scanned down rather than across.',
  },
  {
    id: 'table',
    key: 'E',
    name: 'Table',
    note: 'Figures in aligned columns, for comparing rather than watching.',
  },
]

/** @type {View[]} */
/* No 'Detailed': it only un-clipped the detail line, which 'Rows' already
   shows in full whenever the panel is wide enough. Two views that differ at
   one width and not at another are a picker entry nobody can predict. */
const LIST_VIEWS = [
  { id: 'rows', key: 'F', name: 'Rows', note: 'As the dashboard draws them.' },
  { id: 'dense', key: 'G', name: 'Dense', note: 'No detail line, half the padding.' },
  { id: 'summary', key: 'I', name: 'Summary', note: 'The tallies only — no rows at all.' },
]

/** @type {View[]} */
export const CHART_VIEWS = [
  { id: 'auto', key: 'J', name: 'Auto-fit', note: 'As many columns as fit at 360px.' },
  { id: 'stack', key: 'K', name: 'Stacked', note: 'One chart per row: the widest time axis.' },
  { id: 'dense', key: 'L', name: 'Three up', note: 'Three fixed columns, more metrics per screen.' },
  { id: 'focus', key: 'M', name: 'Focus', note: 'One chart large, the rest in a rail beside it.' },
]

/**
 * The panel keys the board knows, and how wide each starts. 6 = full width.
 *
 * The owner's own wall, made the default (2026-09-26): Servers a third and
 * Active alerts two thirds side by side - the machines and what is wrong
 * with them in one glance - then Targets and Services half each, then
 * Updates across the bottom, where its long notes have the whole row.
 */
export const DEFAULT_SPAN = {
  servers: 2,
  alerts: 4,
  targets: 3,
  services: 3,
  updates: 6,
  'signed-in': 6,
}
export const FALLBACK_SPAN = 3

/** Where each panel starts, for a board nobody has rearranged. A panel not
 *  named here sorts after these, in the order the app draws it. */
export const DEFAULT_ORDER = Object.freeze(['servers', 'alerts', 'targets', 'services', 'updates', 'signed-in'])

/** How the monitoring stack lays itself out on the admin panel's Monitoring
 *  stack tab. Same vocabulary as the Servers panel, because it is the same
 *  question - how much of each thing to show, and how many across. */
export const STACK_VIEWS = [
  { id: 'compact', key: 'N', name: 'Compact', note: 'One narrow column, half the padding.' },
  { id: 'grid', key: 'O', name: 'Grid', note: 'As many blocks across as fit — the whole stack in one go.' },
  { id: 'table', key: 'P', name: 'Table', note: 'Every service as aligned columns, for comparing.' },
]

/* Grid rather than the dashboard's own single column: the stack has five
   blocks and this is the one view that shows all of them without scrolling
   past the fold. A stored 'list' or 'gallery' from before fails isStackView
   and falls back here. */
export const DEFAULT_STACK_VIEW = 'grid'
export const isStackView = (id) => STACK_VIEWS.some((v) => v.id === id)

/** Only the Servers panel - and the network side's Devices, the same cards -
 *  draws cards; everything else in the overview is rows. */
export const viewsFor = (panelKey) => (panelKey === 'servers' || panelKey === 'devices' ? SERVER_VIEWS : LIST_VIEWS)

/** The first entry of a catalogue is always the dashboard's own appearance. */
export const defaultView = (panelKey) => viewsFor(panelKey)[0].id

export const isView = (panelKey, id) => viewsFor(panelKey).some((v) => v.id === id)

export const viewName = (panelKey, id) =>
  viewsFor(panelKey).find((v) => v.id === id)?.name ?? viewsFor(panelKey)[0].name

/**
 * Panels that cannot be taken off the board: Active alerts and Servers.
 *
 * The same reasoning that keeps the fleet filters out of storage. A choice
 * made once in this browser outlives the reason for it: somebody hides the
 * alerts to tidy a demo, and a week later the wall display in the same
 * browser shows green cards and no alert list during an outage, with nothing
 * on screen to say a panel is missing. These two are how the page says
 * something is wrong, so the Widgets list will not switch them off, and a
 * hidden flag already stored for them (by an older build) is dropped on load.
 * They can still be moved, resized and given another view.
 */
const PINNED_PANELS = Object.freeze(['alerts', 'servers'])

/** A panel's heights (board.js); M is the default and is never stored. */
export const HEIGHTS = ['s', 'm', 'l', 'xl']
export const isPinned = (key) => PINNED_PANELS.includes(key)

/**
 * The board's saved layout, cleaned: `{ [panelKey]: { span, height, order,
 * view, hidden } }` with anything that is not one of those, or not of the right
 * type, dropped. A stored value is only ever a hint - hand-edited, written
 * by an older build, or cut short by a full disk - and a bad one must cost
 * that panel its saved place, not the page its render.
 *
 * @param spans   the widths the board offers
 * @param pinned  the board's panels that cannot be hidden
 */
export function sanitizeLayout(value, spans, pinned = isPinned) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    // `__proto__` as an own key would set the result's prototype instead.
    if (key === '__proto__' || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const clean = {}
    if (spans.includes(entry.span)) clean.span = entry.span
    if (entry.height !== 'm' && HEIGHTS.includes(entry.height)) clean.height = entry.height
    if (Number.isFinite(entry.order)) clean.order = entry.order
    if (typeof entry.view === 'string') clean.view = entry.view
    if (entry.hidden === true && !pinned(key)) clean.hidden = true
    out[key] = clean
  }
  return out
}

export const CHART_DEFAULT = 'auto'
export const isChartView = (id) => CHART_VIEWS.some((v) => v.id === id)
