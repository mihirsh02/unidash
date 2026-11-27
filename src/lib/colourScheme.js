// ---------------------------------------------------------------------------
// The colour schemes UniDash can wear, and the one place one is put on.
// ---------------------------------------------------------------------------
// Each is the same glass over a dark sky, tinted a different way; theme.css
// holds their colours under `:root[data-scheme='<id>']`. The status hues do
// not move between them - green is fine and red is a fault in every one - so
// a scheme is a matter of taste, never of meaning.
//
// Chosen in the edit bar, remembered per browser like the other view
// settings, and put on <html> before the first paint (main.jsx), so a reload
// never flashes the default first.
// ---------------------------------------------------------------------------
import { readStored } from './storage.js'

export const SCHEMES = [
  { id: 'aurora', label: 'Aurora', swatch: '#8b5cf6' },
  { id: 'glacier', label: 'Glacier', swatch: '#0ea5e9' },
  { id: 'ember', label: 'Ember', swatch: '#f97316' },
  { id: 'jade', label: 'Jade', swatch: '#10b981' },
  { id: 'orchid', label: 'Orchid', swatch: '#d946ef' },
  { id: 'graphite', label: 'Graphite', swatch: '#64748b' },
]

export const DEFAULT_SCHEME = 'graphite'
export const SCHEME_KEY = 'colourScheme'

export const isScheme = (id) => SCHEMES.some((p) => p.id === id)

export function applyScheme(id) {
  document.documentElement.dataset.scheme = isScheme(id) ? id : DEFAULT_SCHEME
}

/** The stored scheme, or the default for a first visit or an entry this build does not know. */
export const storedScheme = () => readStored(SCHEME_KEY, DEFAULT_SCHEME, isScheme)
