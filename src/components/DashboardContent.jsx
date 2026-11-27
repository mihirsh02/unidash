import { lazy, Suspense, useEffect } from 'react'
import { AwayCard, NewsCards } from './AlertNews'
import OverviewView from './OverviewView'
import useBoardLayout from '../hooks/useBoardLayout'
import PanelBoundary from './PanelBoundary'

// The fleet overview is the landing view; the detail page and the PromQL
// explorer are only reachable by clicking something. Loading them on demand
// keeps their code (and the charting they pull in) out of the first paint,
// which is otherwise 40% code nobody on this page runs. The dialogs are lazy
// too, inside AppDialogs.
const ServerDetail = lazy(() => import('./ServerDetail'))
const QueryPanel = lazy(() => import('./QueryPanel'))
const AdminPage = lazy(() => import('./AdminPage'))
const AvailabilityView = lazy(() => import('./AvailabilityView'))
// The network side's overview: its own chunk, since a servers-only reader -
// and every servers account - never opens it.
const NetworkOverview = lazy(() => import('./NetworkOverview'))
// The edit bar, and the stylesheet for edit mode with it: a page nobody is
// arranging needs neither. The footer's Edit layout button fetches it
// (BoardControls.jsx), so it is usually here before it is asked for.
const EditBar = lazy(() => import('./EditBar'))

// Only the detail page is fetched ahead of time, a moment after first paint:
// it is where nearly every click from the overview goes, and it carries the
// chart code, so having it in the module cache is what makes a card open
// without a wait.
const PREFETCH = [() => import('./ServerDetail')]

function usePrefetchOnIdle() {
  useEffect(() => {
    // A chunk that has gone (a redeploy renamed it) is not an error here:
    // the click that needs it goes through the error boundary instead.
    const run = () => PREFETCH.forEach((load) => load().catch(() => {}))
    // requestIdleCallback is not in Safari; a timeout is a fine stand-in, and
    // either way this waits until after the first paint has happened.
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(run, { timeout: 2000 })
      return () => cancelIdleCallback(id)
    }
    const id = setTimeout(run, 1000)
    return () => clearTimeout(id)
  }, [])
}

/**
 * The page under the header: whichever view the shell has decided is up, and
 * the page-level notices above it.
 *
 * Split from the shell (Dashboard.jsx: rail, header, route, dialogs) so it
 * and the views it chooses between read as two things. This holds no state; the
 * shell passes it what the views need.
 *
 * @param view      'fleet' | 'network' | 'server' | 'promql' | 'availability' |
 *                  'admin', already corrected for a link to a server this
 *                  inventory does not hold, and for anyone but a Super Admin
 *                  on the admin panel's address
 * @param selected  the server whose page is open, when view is 'server'
 * @param overview  the OverviewView props, passed through
 * @param network   the NetworkOverview props, passed through
 * @param servers   the machines the Availability view lists - the side's
 */
export default function DashboardContent({
  view,
  selected,
  degraded,
  error,
  inventoryUnreachable,
  live,
  rangeMinutes,
  domains,
  actions,
  onShowFleet,
  onOpenServer,
  overview,
  network = null,
  servers = live,
  news = null,
  admin = null,
}) {
  usePrefetchOnIdle()
  const editing = useBoardLayout()?.editing
  return (
    <div className="content">
      {/* While a board is being arranged, the bar that runs it, above
          everything on the page. */}
      {editing && (
        <Suspense fallback={null}>
          <EditBar scope={view === 'server' && selected ? 'server' : view === 'network' ? 'network' : 'overview'} />
        </Suspense>
      )}
      {/* Said once, at the top, rather than as a failure on every control
          somebody presses. The fleet below is still live - it comes from
          Prometheus, not the database - so the page is worth reading. */}
      {degraded && (
        <div className="panel-error page-error degraded-banner">
          The accounts database is unreachable. Sign-in and the fleet still work from the last
          known copy, but nothing can be changed until it is back.
        </div>
      )}
      {/* Not for an API that is simply not answering: the line under the
          header already says so, and the fleet below is the last copy. */}
      {error && !inventoryUnreachable && <div className="panel-error page-error">{error}</div>}

      {/* What other people did about alerts while this account was away,
          and, fixed at the top, what they are doing now (AlertNews). */}
      {news && (
        <>
          <AwayCard events={news.away} nameOf={news.nameOf} onOpen={onOpenServer} onDismiss={news.dismissAway} />
          <NewsCards cards={news.cards} nameOf={news.nameOf} onOpen={onOpenServer} onDismiss={news.dismissCard} />
        </>
      )}

      {view === 'server' && selected ? (
        <PanelBoundary title={selected.name} resetKey={selected.id}>
          <Suspense fallback={<div className="view-loading" aria-busy="true" />}>
            <ServerDetail
              key={selected.id}
              server={selected}
              fleet={live}
              rangeMinutes={rangeMinutes}
              onBack={onShowFleet}
              onOpenServer={onOpenServer}
              domains={domains}
              {...actions}
            />
          </Suspense>
        </PanelBoundary>
      ) : view === 'availability' ? (
        <PanelBoundary title="Availability">
          <Suspense fallback={<div className="view-loading" aria-busy="true" />}>
            <AvailabilityView servers={servers} domains={domains} onOpenServer={onOpenServer} onBack={onShowFleet} />
          </Suspense>
        </PanelBoundary>
      ) : view === 'network' && network ? (
        <PanelBoundary title="Network">
          <Suspense fallback={<div className="view-loading" aria-busy="true" />}>
            <NetworkOverview {...network} error={error} onOpenServer={onOpenServer} />
          </Suspense>
        </PanelBoundary>
      ) : view === 'admin' && admin ? (
        <PanelBoundary title="Admin panel">
          <Suspense fallback={<div className="view-loading" aria-busy="true" />}>
            <AdminPage
              tab={admin.tab}
              onTab={admin.onTab}
              onBack={onShowFleet}
              domains={domains}
              currentUser={admin.currentUser}
              fleetSize={admin.fleetSize}
              configProblems={admin.configProblems}
            />
          </Suspense>
        </PanelBoundary>
      ) : view === 'promql' ? (
        <PanelBoundary title="Query">
          <Suspense fallback={<div className="view-loading" aria-busy="true" />}>
            <QueryPanel rangeMinutes={rangeMinutes} />
          </Suspense>
        </PanelBoundary>
      ) : (
        <OverviewView {...overview} error={error} onOpenServer={onOpenServer} />
      )}
    </div>
  )
}
