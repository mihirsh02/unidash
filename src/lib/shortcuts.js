// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------
// The table the "Keyboard shortcuts" dialog draws, and the one function that
// decides what a keypress means. hooks/useShortcuts.js listens and acts;
// everything that can be decided without a DOM is decided here, and tested.
//
// Moving between servers is not on the list as a shortcut of its own. Every
// card and row in the Servers panel is already a button, so Tab and
// Shift+Tab walk them in the order they are drawn and Enter opens the one
// focused - a second highlight driven by j/k would be a focus model beside
// the browser's, and the two would disagree the moment somebody used both.
// ---------------------------------------------------------------------------

/** The fleet search box's id (FleetToolbar), which "/" focuses. */
export const SEARCH_ID = 'fleet-search'

/** How long the second key of a two-key shortcut ("g" then "o") may take. */
export const CHORD_MS = 1500

/**
 * What the help dialog lists, in its order. `keys` is one way to press it;
 * `or` is another, drawn after it.
 */
export const SHORTCUTS = [
  { keys: ['Ctrl', 'K'], or: ['⌘', 'K'], label: 'Open the command palette: jump to a server or run an action' },
  { keys: ['/'], label: 'Search the fleet' },
  { keys: ['g', 'o'], label: 'Go to the fleet overview' },
  { keys: ['g', 'a'], label: 'Go to Active alerts' },
  { keys: ['g', 'n'], label: 'Go to the network side' },
  { keys: ['g', 's'], label: 'Go to the servers side' },
  { keys: ['Esc'], label: 'Close the dialog on top, or clear the search' },
  { keys: ['?'], label: 'Show these shortcuts' },
  { keys: ['Tab'], or: ['Shift', 'Tab'], label: 'Move between servers and controls; Enter opens a server' },
]

/**
 * Is focus somewhere keys are text? A field, a list box being typed into, an
 * editable region. Buttons and checkboxes are not: "/" on a focused card is
 * still a request to search.
 */
export function isTyping(el) {
  if (!el || typeof el !== 'object') return false
  if (el.isContentEditable) return true
  const tag = String(el.tagName || '').toLowerCase()
  if (tag === 'textarea' || tag === 'select') return true
  if (tag !== 'input') return false
  const type = String(el.type || 'text').toLowerCase()
  return !['button', 'checkbox', 'radio', 'range', 'reset', 'submit', 'color', 'file', 'image'].includes(type)
}

/**
 * What a keypress asks for.
 *
 * `pending` is the first key of a chord that is still waiting for its second
 * - `{ key: 'g', at }` - or null. Returns `{ command, pending }`: the command
 * ('palette', 'search', 'overview', 'alerts', 'network', 'servers', 'help',
 * 'escape') or null, and what is pending after this key.
 *
 * Ctrl+K and Cmd+K are the only shortcuts with a modifier, and the only ones
 * heard while typing: the palette is where somebody typing goes next. Every
 * other shortcut is a plain key - Shift aside, which "?" needs on most
 * layouts - and is ignored with Ctrl, Alt or Meta held, so the browser's and
 * the system's own shortcuts are left alone.
 *
 * @param event   { key, ctrlKey, metaKey, altKey }
 * @param typing  whether focus is in a text field (isTyping)
 * @param now     ms, for the chord's timeout
 */
export function resolveKey(event, { pending = null, typing = false, now = 0 } = {}) {
  const key = event.key
  if ((event.ctrlKey || event.metaKey) && !event.altKey && String(key).toLowerCase() === 'k') {
    return { command: 'palette', pending: null }
  }
  if (typing || event.ctrlKey || event.metaKey || event.altKey) return { command: null, pending: null }
  if (key === 'Escape') return { command: 'escape', pending: null }
  const chord = pending && now - pending.at <= CHORD_MS ? pending.key : null
  if (chord === 'g') {
    if (key === 'o') return { command: 'overview', pending: null }
    if (key === 'a') return { command: 'alerts', pending: null }
    if (key === 'n') return { command: 'network', pending: null }
    if (key === 's') return { command: 'servers', pending: null }
  }
  if (key === 'g') return { command: null, pending: { key: 'g', at: now } }
  if (key === '/') return { command: 'search', pending: null }
  if (key === '?') return { command: 'help', pending: null }
  return { command: null, pending: null }
}
