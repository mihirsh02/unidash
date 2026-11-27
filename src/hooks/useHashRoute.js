import { useCallback, useEffect, useState } from 'react'
import { formatRoute, parseRoute, sameRoute } from '../lib/route.js'

/**
 * The view on screen, kept in the URL's hash (lib/route.js), and a way to
 * change it. A change pushes a history entry, so Back returns to the previous
 * view rather than leaving the app; Back, Forward and a hand-edited hash are
 * all read back through popstate/hashchange. `replace` rewrites the current
 * entry instead, for correcting a link that names a server that is gone.
 */
export default function useHashRoute() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash))

  useEffect(() => {
    const ac = new AbortController()
    const onChange = () => {
      const next = parseRoute(window.location.hash)
      setRoute((prev) => (sameRoute(prev, next) ? prev : next))
    }
    window.addEventListener('popstate', onChange, { signal: ac.signal })
    window.addEventListener('hashchange', onChange, { signal: ac.signal })
    return () => ac.abort()
  }, [])

  const navigate = useCallback((next, { replace = false } = {}) => {
    // pushState rather than assigning location.hash: the latter fires
    // hashchange, and this would then set the same route twice. Pushed only
    // when the view really changes, so clicking the overview while on it
    // does not fill the history with copies of one page.
    if (replace) window.history.replaceState(window.history.state, '', formatRoute(next))
    else if (!sameRoute(parseRoute(window.location.hash), next)) {
      window.history.pushState(null, '', formatRoute(next))
    }
    setRoute((prev) => (sameRoute(prev, next) ? prev : next))
  }, [])

  return [route, navigate]
}
