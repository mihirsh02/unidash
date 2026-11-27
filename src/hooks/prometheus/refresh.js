// ---------------------------------------------------------------------------
// The shared refresh clock, and the feeds asked for beside it
// ---------------------------------------------------------------------------
// RefreshProvider publishes the one clock every panel reads (see
// usePrometheus.js for why there is only one), and renders Feeds: the
// scrape targets and Prometheus's build info, asked for once a tick and
// handed out through context. Both contexts are created here, once.
// ---------------------------------------------------------------------------

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { fetchBuildInfo, fetchTargets } from '../../lib/prometheus'
import { NO_ROWS, useFetch } from './fetch'

const RefreshContext = createContext({ tick: 0, at: Date.now() })

/**
 * Publishes the shared refresh clock.
 * @param refreshMs  poll interval; 0 disables automatic refresh
 * @param manualKey  bump to force an immediate refresh (the toolbar button)
 */
export function RefreshProvider({ refreshMs, manualKey = 0, children }) {
  const [clock, setClock] = useState(() => ({ tick: 0, at: Date.now() }))
  // When the clock last moved, for deciding whether a tab coming back into
  // view has missed a tick. A ref: nothing renders from it.
  const lastAdvance = useRef(0)

  const advance = useCallback(() => {
    lastAdvance.current = Date.now()
    setClock((prev) => ({ tick: prev.tick + 1, at: Date.now() }))
  }, [])

  // A hidden tab does not poll. A wall display left on another tab, or a
  // laptop with the lid half shut, was asking for the whole fleet every few
  // seconds for a page nobody could see. Coming back is answered at once if a
  // tick fell due meanwhile, so the page never shows the moment it was left.
  useEffect(() => {
    if (!refreshMs) return undefined
    const id = setInterval(() => {
      if (!document.hidden) advance()
    }, refreshMs)
    const onVisible = () => {
      if (!document.hidden && Date.now() - lastAdvance.current >= refreshMs) advance()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshMs, advance])

  // Manual refresh. Skip the first run so mounting does not immediately
  // invalidate the initial fetch every panel has already started.
  const mounted = useRef(false)
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    advance()
  }, [manualKey, advance])

  // createElement rather than JSX: this module is a .js file, which the React
  // plugin does not run through the JSX transform.
  return createElement(RefreshContext.Provider, { value: clock }, createElement(Feeds, null, children))
}

export function useRefresh() {
  return useContext(RefreshContext)
}

// ---------------------------------------------------------------------------
// Feeds more than one component reads
// ---------------------------------------------------------------------------
// The scrape targets are read by the fleet join and by the Targets panel; the
// build info by the header, the stale-data line and the admin panel's
// Monitoring stack tab. Each used to ask for itself, so every tick sent both
// requests twice. They are asked once here,
// beside the clock, and handed out through context.

const FeedsContext = createContext(null)

const IDLE = { data: null, error: null, unreachable: false, at: null, loading: false }

function Feeds({ children }) {
  const { tick } = useContext(RefreshContext)
  const targets = useFetch(
    (signal) => fetchTargets(signal).then((data) => data?.activeTargets || []),
    `targets|${tick}`,
    NO_ROWS,
    'targets'
  )
  const build = useFetch((signal) => fetchBuildInfo(signal), `build|${tick}`, null, 'build')

  const { data: tData, error: tError, unreachable: tUnreachable, at: tAt, loading: tLoading } = targets
  const { data: bData, error: bError, unreachable: bUnreachable, at: bAt, loading: bLoading } = build
  const value = useMemo(
    () => ({
      targets: { data: tData, error: tError, unreachable: tUnreachable, at: tAt, loading: tLoading },
      build: { data: bData, error: bError, unreachable: bUnreachable, at: bAt, loading: bLoading },
    }),
    [tData, tError, tUnreachable, tAt, tLoading, bData, bError, bUnreachable, bAt, bLoading]
  )
  return createElement(FeedsContext.Provider, { value }, children)
}

function useFeeds() {
  return useContext(FeedsContext) || { targets: { ...IDLE, data: NO_ROWS }, build: IDLE }
}

export function useTargets() {
  return useFeeds().targets
}

/**
 * Is Prometheus itself answering? For the top bar's error line, the
 * stale-data line under it, and the Monitoring stack tab's Prometheus block.
 */
export function useConnection() {
  const { data, loading, error, unreachable, at } = useFeeds().build

  return {
    // Error first: the failed tick keeps the last answer in `data`, and the
    // other order would go on calling a Prometheus that has stopped
    // answering "connected".
    status: error ? 'error' : loading && !data ? 'connecting' : 'connected',
    version: data?.version || null,
    error,
    // Not answering at all, as opposed to answering "sign in" - see
    // isUnreachable. `at` is the last time it did answer.
    unreachable,
    at,
  }
}
