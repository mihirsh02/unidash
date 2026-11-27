import { useEffect, useState } from 'react'
import { fetchAgentVersions } from '../lib/inventory'

// The API's version changes only when it is redeployed, so this is asked
// rarely: on mount, then every ten minutes for a page left open across a
// deploy.
const EVERY_MS = 10 * 60 * 1000

/**
 * The agent version the API ships per OS, `{ windows, linux }`, or null
 * until it has answered (or if it refuses: the page then shows a machine's
 * version without comparing it). See lib/agentVersion.js.
 */
export default function useAgentVersions() {
  const [versions, setVersions] = useState(null)
  useEffect(() => {
    const controller = new AbortController()
    const load = () =>
      fetchAgentVersions(controller.signal)
        .then((v) => setVersions(v && typeof v === 'object' ? v : null))
        // Keep the last answer: a lapsed session or a restarting API does
        // not make the versions it gave wrong.
        .catch(() => {})
    load()
    const timer = setInterval(load, EVERY_MS)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [])
  return versions
}
