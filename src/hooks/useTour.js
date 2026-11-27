import { useCallback, useEffect, useState } from 'react'
import { markSeen, shouldOffer } from '../lib/tour'

// After the page has something to show, how long to let the board draw
// before the welcome card goes over it.
const SETTLE_MS = 800

/**
 * Whether the first-run tour is up, and how it starts (lib/tour.js has the
 * rules, components/Tour.jsx draws it).
 *
 * Offered by itself once `ready` - signed in, and the inventory's first
 * answer in - on the first signed-in visit in this browser; replayed from
 * the user menu and the command palette at any time. Closing it, by Skip,
 * Escape or Done, is what remembers it.
 *
 * @returns {{ tour: null | 'welcome' | 'steps', replay: () => void, close: () => void }}
 */
export default function useTour(ready) {
  const [tour, setTour] = useState(null)
  useEffect(() => {
    if (!ready || !shouldOffer({ authenticated: true, search: window.location.search })) return undefined
    const timer = setTimeout(() => setTour((t) => t || 'welcome'), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [ready])
  const replay = useCallback(() => setTour('steps'), [])
  const close = useCallback(() => {
    markSeen()
    setTour(null)
  }, [])
  return { tour, replay, close }
}
