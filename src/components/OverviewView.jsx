import { useEffect, useState } from 'react'
import ActiveAlertsPanel from './ActiveAlertsPanel'
import ChangesSlot from './ChangesSlot'
import FleetOverview from './FleetOverview'
import ServicesPanel from './ServicesPanel'
import SignedInPanel from './SignedInPanel'
import TargetsPanel from './TargetsPanel'
import UpdatesPanel from './UpdatesPanel'
import PanelBoundary from './PanelBoundary'
import { BoardSlot } from '../hooks/useBoardLayout'

// How long the panels under the grid wait for it at most (see gridSettled).
const SETTLE_CEILING_MS = 3000

/**
 * The landing view: the active alerts, the grid of machines, and the three
 * panels under it.
 *
 * Almost nothing here is state - it is the arrangement of what App already
 * holds, pulled out so App reads as a shell (rail, header, which view, which
 * dialogs) and this reads as a page. The one exception is when the panels
 * under the grid first appear (gridSettled). The board (fleet.css) flattens
 * `.overview-alerts`, `.fleet` and `.overview-bottom` with `display: contents`,
 * so the elements below are the ones it re-arranges; keep their class names.
 *
 * Each panel sits in a BoardSlot, which names it for the board
 * (hooks/useBoardLayout.js) without adding an element: the panel's own root
 * is a BoardPanel, and it is that element the board sizes and orders.
 */
export default function OverviewView({
  fleet,
  live,
  summary,
  visible,
  shown,
  loading,
  error,
  answeredAt,
  groupBy,
  onGroupChange,
  groups,
  statusFilter,
  activeAlerts,
  onOpenServer,
  onStatusFilter,
  onClearFilters,
}) {
  // Before the inventory's first answer. FleetOverview paints its placeholder
  // grid in this state, and the alerts panel is drawn above it (below).
  const firstLoad = loading && fleet.length === 0

  // Nothing is drawn under a panel whose height is not known yet. Alerts come
  // first on the board, and until their first answer nobody knows how tall
  // their list is - one row or six - so anything drawn under it would move by
  // the difference when it lands. The Servers panel is laid out from the start (its queries run, its
  // placeholder grid has its height) but kept invisible until then: an
  // element nobody can see yet moves nobody's eye, and it is not a layout
  // shift. The alerts panel's own placeholder rows are the loading state
  // meanwhile.
  //
  // A latch, not a condition: `loading` is true again for a moment on every
  // refresh, and nothing must go away once it is up. Set during render
  // (React's pattern for state derived from props), so the frame that settles
  // it already shows the result. The timer is the ceiling for a question that
  // never comes back.
  //
  // "Their first answer" is the alerts AND the inventory: the list shows only
  // the alerts for machines the grid is showing (`shown`), and before the
  // inventory has answered that is none of them - so an alert list that
  // arrived first drew one row and then grew by the rest when the fleet
  // landed. Until both are in, the panel keeps its placeholders (`ready`).
  const alertsAnswered = activeAlerts.at != null || Boolean(activeAlerts.error)
  const alertsReady = alertsAnswered && !firstLoad
  const [alertsSettled, setAlertsSettled] = useState(false)
  if (!alertsSettled && alertsReady) setAlertsSettled(true)
  useEffect(() => {
    if (alertsSettled) return undefined
    const id = setTimeout(() => setAlertsSettled(true), SETTLE_CEILING_MS)
    return () => clearTimeout(id)
  }, [alertsSettled])

  // The panels under the grid wait until the grid has stopped changing
  // height, once, on the first load. Until the first metrics are in, every
  // card is a 225px placeholder; then each becomes what its host is - a down
  // host's card is a third shorter - and a down host's card changes again
  // when the question of when it was last seen comes back. Every one of those
  // moved the Targets, Services and Updates panels, which were already drawn
  // underneath. Drawn after the last of them, they arrive in place: a panel
  // appearing below everything else moves nothing. Latched and capped like
  // alertsSettled, and after it.
  const [gridSettled, setGridSettled] = useState(false)
  const metricsPending = loading && live.every((server) => server.status === 'unknown')
  const lastSeenPending = live.some((server) => server.lastSeenPending)
  if (!gridSettled && alertsSettled && fleet.length > 0 && !metricsPending && !lastSeenPending) {
    setGridSettled(true)
  }
  useEffect(() => {
    if (gridSettled || !fleet.length) return undefined
    const id = setTimeout(() => setGridSettled(true), SETTLE_CEILING_MS)
    return () => clearTimeout(id)
  }, [gridSettled, fleet.length])

  return (
    <>
      {/* What changed since the reader last looked: one row above the board,
          and nothing at all when nothing did (ChangesSlot). */}
      <ChangesSlot fleet={fleet} answeredAt={answeredAt} />
      {/* What has actually fired comes first: it is the only panel here whose
          contents exist when nobody is looking, and it says which of the
          cards below to look at. In a wrapper of its own so the board can
          flatten it like the others (fleet.css). */}
      {/* On the first load too, while the inventory is still out and the
          Servers panel below is a grid of placeholders. It used to wait for
          the fleet and then arrive ABOVE that grid, pushing everything down
          by its own height - the largest layout shift on the page. */}
      {(fleet.length > 0 || firstLoad) && (
        <div className="overview-alerts">
          <BoardSlot id="alerts">
            <PanelBoundary title="Active alerts">
              <ActiveAlertsPanel shown={shown} activeAlerts={activeAlerts} ready={!firstLoad} />
            </PanelBoundary>
          </BoardSlot>
        </div>
      )}
      {/* Every panel fails on its own (PanelBoundary): one that cannot draw
          leaves the rest of the wall up. None adds an element while healthy,
          so the board's display: contents flattening is unaffected. */}
      <BoardSlot id="servers">
      <PanelBoundary title="Servers">
      <FleetOverview
        fleet={fleet}
        live={live}
        summary={summary}
        visible={visible}
        loading={loading}
        error={error}
        answeredAt={answeredAt}
        onOpenServer={onOpenServer}
        groupBy={groupBy}
        onGroupChange={onGroupChange}
        groups={groups}
        statusFilter={statusFilter}
        onStatusFilter={onStatusFilter}
        onClearFilters={onClearFilters}
        waiting={!alertsSettled}
      />
      </PanelBoundary>
      </BoardSlot>
      {fleet.length > 0 && gridSettled && (
        <div className="overview-bottom">
          {/* The health panel shares its row with nothing now the alerts have
              moved above the grid; the wide panels below each take a row of
              their own. Still a container of its own rather than part of one
              grid, because a full-row item in an auto-fit grid pins the track
              count and leaves empty columns beside a narrower panel. */}
          <div className="overview-health">
            <BoardSlot id="targets">
              <PanelBoundary title="Targets">
                <TargetsPanel shown={shown} />
              </PanelBoundary>
            </BoardSlot>
          </div>
          <BoardSlot id="services">
            <PanelBoundary title="Services">
              <ServicesPanel fleet={live} shown={shown} />
            </PanelBoundary>
          </BoardSlot>
          <BoardSlot id="updates">
            <PanelBoundary title="Updates">
              <UpdatesPanel fleet={live} shown={shown} />
            </PanelBoundary>
          </BoardSlot>
          <BoardSlot id="signed-in">
            <PanelBoundary title="Signed in now">
              <SignedInPanel onOpenServer={onOpenServer} />
            </PanelBoundary>
          </BoardSlot>
        </div>
      )}
    </>
  )
}
