import { useCallback, useEffect, useState } from 'react'
import { fetchDomains } from '../lib/inventory'

/**
 * The domain list, fetched once and refetched on demand.
 *
 * Deliberately outside the refresh clock that drives the metric panels:
 * domains are inventory, changed only when somebody edits them, and polling
 * them every 15 seconds would be a request per tick to learn nothing.
 *
 * A failed fetch resolves to an empty list rather than an error state. Domains
 * are an organising convenience; if the endpoint is unavailable the grid
 * should lose its grouping options, not its servers.
 */
export default function useDomains() {
  const [domains, setDomains] = useState([])
  // Bumping this is how a caller asks for a refetch — the request lives in the
  // effect, so it is cancelled properly if the component goes away mid-flight.
  const [key, setKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetchDomains().then(
      (list) => {
        if (!cancelled) setDomains(list)
      },
      () => {
        if (!cancelled) setDomains([])
      }
    )
    return () => {
      cancelled = true
    }
  }, [key])

  const reload = useCallback(() => setKey((k) => k + 1), [])

  return { domains, reload }
}
