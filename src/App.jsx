import { startTransition, useCallback, useEffect, useState } from 'react'
import { DEFAULT_REFRESH_MS, isRefreshMs } from './config'
import useAuth, { AuthProvider } from './hooks/useAuth'
import { BoardLayoutProvider } from './hooks/useBoardLayout'
import SignInPage from './components/SignInPage'
import useStoredState from './hooks/useStoredState'
import { fetchActiveAlerts } from './lib/activeAlerts'
import { earlySettled, startEarly } from './lib/early'
import { listServers } from './lib/inventory'
import { fetchFleetMetrics } from './lib/fleetBatch'
import './App.css'
import './fleet.css'

// The dashboard is a chunk of its own (Dashboard.jsx says why). It is asked
// for when AuthGate first wants it - the moment the session answers, which,
// preloaded by index.html, is about when this module has finished running.
// Not before, even though that would be a few milliseconds sooner: fetched
// and run alongside the sign-in page, it lengthened that page's first paint
// and was the only long task on it, for code a signed-out visitor may never
// run. The sign-in page asks for it instead once somebody starts typing
// (onIntent), so it is usually cached by the time they are signed in.
const loadDashboard = () => import('./Dashboard.jsx')
// How long the dashboard waits for its first data before showing without it.
const EARLY_CAP_MS = 1000
// A failure here is not reported: AuthGate asks again when it wants the
// page, and a chunk that is really gone reaches the error boundary there.
const prefetchDashboard = () => {
  loadDashboard().catch(() => {})
}

/**
 * The sign-in page instead of the dashboard, when the server shows nothing to
 * signed-out visitors and nobody is signed in. Everything else - a server
 * that allows anonymous reads, the one-time setup, an unreachable API - goes
 * to the dashboard as before, which handles each of those itself.
 *
 * Nothing renders until the session answers, so the dashboard never flashes
 * up empty before being replaced. It answers in milliseconds.
 *
 * The dashboard's chunk is loaded by hand rather than through lazy() and
 * Suspense. React holds back content that resolves under a Suspense fallback
 * until the fallback has been up for 300ms, so as not to flash a spinner -
 * and here the fallback is an empty page, so all that did was keep a
 * dashboard that had already arrived off the screen for up to a third of a
 * second on every load. A failed load is thrown from render, where the error
 * boundary picks it up and reloads once for a renamed chunk, as it did with
 * lazy().
 */
function AuthGate({ dashboardProps }) {
  const { loading, authRequired, readsProtected, authenticated, setupRequired } = useAuth()
  const signInPage = authRequired && readsProtected && !authenticated && !setupRequired
  const dashboard = !loading && !signInPage
  const [chunk, setChunk] = useState(null)
  useEffect(() => {
    if (!dashboard || chunk) return undefined
    // The alert list and the inventory, asked for now rather than once the
    // chunk has arrived and its panels have rendered (lib/early.js says why).
    // Both, because the alert list is filtered to the machines the inventory
    // holds and is not drawn until both have answered (OverviewView).
    startEarly('alerts', fetchActiveAlerts)
    startEarly('servers', listServers)
    // And the fleet's live health, so the grid's first frame has every card's
    // status and rings instead of placeholders that re-render a moment later.
    startEarly('fleet', () => fetchFleetMetrics(Math.floor(Date.now() / 1000)))
    // The page is shown once its chunk is in AND those have answered, so its
    // first frame already has the alerts and the cards in it - the alerts are
    // the largest thing it draws - instead of a frame of placeholders and
    // then a second one. All are small and started with the chunk, so nearly
    // always in first; the cap is for an API that is slow to answer, when the
    // page is shown anyway and fills in as before.
    //
    // Its first render is a transition: it is the whole page at once, and
    // rendered in one piece it was a single task of 60ms on a fast machine
    // and four times that on a throttled phone. As a transition React builds
    // it in slices of a few milliseconds and hands the thread back between
    // them; the commit and the first layout are still one step each.
    let wanted = true
    Promise.all([loadDashboard(), earlySettled(['alerts', 'servers', 'fleet'], EARLY_CAP_MS)]).then(
      ([module]) => wanted && startTransition(() => setChunk({ Page: module.default })),
      (error) => wanted && setChunk({ error })
    )
    return () => {
      wanted = false
    }
  }, [dashboard, chunk])
  if (loading) return <div className="signin-page" aria-busy="true" />
  if (signInPage) return <SignInPage onIntent={prefetchDashboard} />
  if (chunk?.error) throw chunk.error
  // The same empty page as while the session is asked, for the moment the
  // chunk may still be in flight after it.
  if (!chunk) return <div className="signin-page" aria-busy="true" />
  return <chunk.Page {...dashboardProps} />
}

export default function App() {
  const [refreshMs, setRefreshMs] = useStoredState('refreshMs', DEFAULT_REFRESH_MS, isRefreshMs)
  const [manualKey, setManualKey] = useState(0)

  // useCallback, not an inline arrow, because Dashboard (Dashboard.jsx) puts
  // this in a dependency array (the sign-in/sign-out effect). An inline arrow is a new
  // identity on every render, so that effect re-ran, bumped two pieces of
  // state, re-rendered this component, and made another arrow: an infinite
  // loop that issued 6,579 API requests in ten seconds and tripped the rate
  // limiter.
  //
  // It did not show in production, and that is the part worth remembering.
  // The React Compiler ran on `build` only then, and it memoises this arrow -
  // so the shipped bundle was correct by optimisation rather than by
  // construction, and `npm run dev` was the broken one. A component the
  // compiler declines to handle would have taken the loop to production. The
  // compiler now runs in dev too (vite.config.js), so the two agree.
  const handleManualRefresh = useCallback(() => setManualKey((k) => k + 1), [])

  return (
    // Session state is independent of the refresh clock — it changes when
    // someone signs in, not every 15 seconds — so it sits outside the provider
    // that ticks.
    <AuthProvider>
      {/* The board's layout outlives a sign-out, as the page's other view
          settings do; it is only ever this browser's arrangement. */}
      <BoardLayoutProvider>
        <AuthGate
          dashboardProps={{
            refreshMs,
            manualKey,
            onRefreshChange: setRefreshMs,
            onManualRefresh: handleManualRefresh,
          }}
        />
      </BoardLayoutProvider>
    </AuthProvider>
  )
}
