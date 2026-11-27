import { PROM_SILENT_TEXT, filterLabel, isStateView } from '../lib/fleet'
import { GROUP_OPTIONS } from '../config'
import { useEffect } from 'react'
import useStoredState from '../hooks/useStoredState'
import useAuth from '../hooks/useAuth'
import { ServerIcon, XIcon } from './Icons'
import BoardPanel, { PanelPicker } from './BoardPanel'
import ServerCard from './fleetOverview/ServerCard'
import TableHead from './fleetOverview/TableHead'

// The card, its rings and bars, and the table views' heading are in
// fleetOverview/; this module is the panel that lays them out.

export default function FleetOverview({
  fleet,
  live,
  summary,
  visible,
  loading,
  error,
  answeredAt,
  onOpenServer,
  groupBy,
  // Grouping only rearranges this panel's cards, so its control is here, in
  // the panel's head, rather than in the top bar beside controls that act on
  // the whole page. The network side's Devices panel is already sectioned by
  // type and passes none.
  onGroupChange = null,
  groups,
  statusFilter,
  onStatusFilter,
  onClearFilters,
  waiting = false,
  // The network side draws its Devices panel with this one: the same cards,
  // under its own name, with its own remembered count for the first paint.
  title = 'Servers',
  TitleIcon = ServerIcon,
  noun = 'servers',
  countKey = 'fleetCount',
  // And its own column headings, named per group from what that group's rows
  // draw (lib/side.js deviceHeading). Left out, the servers' own.
  headingFor = null,
}) {
  const { canWrite } = useAuth()
  // Filtering, ordering and grouping happen in useFleetFilters, which owns
  // the controls in the top bar; this component draws what it is handed.
  // The Archived and Trash views list what every other view leaves out.
  const stateView = isStateView(statusFilter)
  // Every server without readings is so because Prometheus has never
  // answered - see prometheusSilent in lib/fleet.js.
  const promSilent = live.some((server) => server.promSilent)

  // Until the first metrics response lands every server reads "awaiting
  // scrape"; a moment later their real statuses arrive and, with the default
  // sort-by-status, the grid re-orders itself - which moved every card and
  // everything below the grid, the last remaining layout shift on first load.
  // Cards are a fixed height, so a placeholder per known server hands the real
  // cards exactly the geometry they end up with and nothing moves. Only taken
  // when the placeholder grid would match that final geometry: any grouping,
  // search or filter can change the number of tiles and add group headings, so
  // in those cases the cards render straight away as before.
  const awaitingFirstMetrics =
    loading &&
    live.length > 0 &&
    live.every((server) => server.status === 'unknown') &&
    groupBy === 'none' &&
    statusFilter === 'all' &&
    visible.length === live.length

  // How many servers there were last time, so the very first paint - before
  // the inventory has answered - can be a grid of that many placeholders
  // rather than the "No servers yet" message. Painting the message and then
  // replacing it with the grid moved everything on the page once per load,
  // which is the one layout shift a monitoring wall cannot afford; the
  // placeholder grid has the grid's exact height, so the answer lands in
  // place. A wrong guess (a server added since) costs one row of shift on
  // one load and is right from then on.
  const [rememberedCount, setRememberedCount] = useStoredState(
    countKey,
    0,
    (value) => Number.isInteger(value) && value >= 0 && value <= 500
  )
  useEffect(() => {
    if (!loading && live.length !== rememberedCount) setRememberedCount(live.length)
  }, [loading, live.length, rememberedCount, setRememberedCount])
  const firstLoad = loading && fleet.length === 0

  if (!fleet.length && !firstLoad) {
    // The inventory has never answered: that is not an empty fleet, and
    // saying "No servers yet" to someone whose servers are all there, behind
    // an API that is restarting, sends them to add them again.
    if (error && answeredAt == null) {
      return (
        <div className="empty-state" role="status">
          <ServerIcon />
          <h2>Can&rsquo;t load the servers</h2>
          <p>
            The UniDash API isn&rsquo;t answering, so the server list hasn&rsquo;t loaded yet.
            This page keeps trying on its own and fills in as soon as it answers.
          </p>
        </div>
      )
    }
    // Really empty. For an administrator that is a new install; for anyone
    // else it is a domain nobody has put a machine in yet, and the Add
    // server button they are pointed at would not be there for them.
    return (
      <div className="empty-state">
        <ServerIcon />
        <h2>No servers yet</h2>
        {canWrite ? (
          <p>
            Use <strong>Add server</strong> in the dock on the left and UniDash writes it to
            Prometheus&rsquo; service-discovery file. Scraping starts within seconds — no
            Prometheus restart.
          </p>
        ) : (
          <p>
            None of the domains you can see has a server in it yet. An administrator can add
            one, or move an existing server into your domain.
          </p>
        )}
      </div>
    )
  }

  return (
    // `waiting`: laid out but not yet shown - OverviewView holds it back until
    // the panel above has its height (see alertsSettled there). On the
    // wrapper, which the board flattens with display: contents; visibility is
    // inherited all the same.
    <div className={waiting ? 'fleet fleet--waiting' : 'fleet'}>
      {/* One card holding the whole fleet, scrolled internally. A growing fleet
          now lengthens this box rather than the page, so the panels below it
          stay where they were - they are what someone scrolls the page to
          reach, and they used to move further away with every server added.

          The card pads; the element inside it scrolls. That split is what keeps
          the padding visible at every scroll position - when the padded box is
          itself the scroller, content travels through the padding and ends up
          flush against the border. The panels below do the same thing.

          It is headed like every other panel on the page, and the header
          carries the tallies and the active filter: they describe what is in
          this box and nothing else, so they belong on it rather than floating
          above it. */}
      <BoardPanel
        className="panel fleet-scroll"
        // Grouping rearranges only this panel's cards, so its control is in
        // this panel's own floating toolbar, a pill beside the view picker,
        // rather than in the top bar (or in the head, where it ran into the
        // health tallies on a narrow panel). The network side's Devices panel
        // is sectioned by type already and passes no onGroupChange.
        tools={
          onGroupChange && (
            <PanelPicker
              id="servers:group"
              mark="⊟"
              label="Group servers by"
              title="Group the cards"
              options={GROUP_OPTIONS.map((o) => ({ id: o.id, name: o.label }))}
              current={groupBy}
              onChoose={onGroupChange}
            />
          )
        }
      >
        <div className="panel-head fleet-head">
          <div className="panel-title panel-title--servers">
            <TitleIcon />
            <span>{title}</span>
            <span className="fleet-count">
              {stateView
                ? `${visible.length} ${filterLabel(statusFilter).toLowerCase()}`
                : visible.length === live.length
                  ? live.length
                  : `${visible.length} of ${live.length}`}
            </span>
          </div>

          <div className="fleet-summary">
            {/* Kept mounted and hidden rather than unmounted, so the indicator
                appearing and disappearing on every refresh cycle does not
                change the width of this row and nudge the layout. First in
                the row, so the space it holds sits on the inside and the
                chips reach the panel's edge. */}
            <span
              className={loading ? 'panel-loading' : 'panel-loading panel-loading-idle'}
              aria-hidden={!loading}
            >
              loading…
            </span>

            {/* The rail can narrow the grid from across the page, so say so
                here, ahead of the tallies it qualifies, with the way out next
                to the statement. */}
            {statusFilter !== 'all' && (
              <span className="active-filter">
                <span className={`status-dot dot-${statusFilter}`} />
                {filterLabel(statusFilter)} only
                <button
                  type="button"
                  className="active-filter-clear"
                  onClick={() => onStatusFilter('all')}
                  aria-label={`Show ${noun} of every status`}
                  title={`Show ${noun} of every status`}
                >
                  <XIcon />
                </button>
              </span>
            )}

            <span className="summary-chip chip-up">{summary.up} healthy</span>
            {summary.down > 0 && (
              <span className="summary-chip chip-down">{summary.down} unreachable</span>
            )}
            {summary.unknown > 0 && (
              <span className="summary-chip chip-unknown">
                {promSilent ? `${summary.unknown} without readings · ${PROM_SILENT_TEXT}` : `${summary.unknown} awaiting scrape`}
              </span>
            )}
            {summary.inactive > 0 && (
              <span className="summary-chip chip-parked">{summary.inactive} inactive</span>
            )}
            {summary.pending > 0 && (
              <span className="summary-chip chip-pending">{summary.pending} pending approval</span>
            )}
          </div>
        </div>

        <div className="fleet-scroll-inner">
          {awaitingFirstMetrics || firstLoad ? (
            <section className="fleet-group">
              <div className="server-grid" aria-busy="true">
              {/* On the skeleton too, so the header does not arrive with the
                  data and push the first row down - see the card-skeleton
                  heights above it, which exist for the same reason. */}
              <TableHead {...headingFor?.(live)} />
                {(firstLoad ? Array.from({ length: Math.max(rememberedCount, 1) }, (_, i) => ({ id: i })) : live).map(
                  (server) => (
                    <div key={server.id} className="server-card card-skeleton" aria-hidden="true" />
                  )
                )}
              </div>
            </section>
          ) : visible.length === 0 ? (
            <div className="panel-empty">
              {stateView ? 'Nothing here.' : `No ${noun} match this filter.`}{' '}
              <button type="button" className="link-btn" onClick={onClearFilters}>
                {stateView ? 'Back to the fleet' : 'Clear filters'}
              </button>
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.key} className="fleet-group">
                {group.label && (
                  <h2 className="fleet-group-title">
                    {group.label}
                    <span className="group-count">{group.servers.length}</span>
                  </h2>
                )}
                <div className="server-grid">
                  <TableHead {...headingFor?.(group.servers)} />
                  {group.servers.map((server) => (
                    <ServerCard key={server.id} server={server} onOpen={onOpenServer} />
                  ))}
                </div>
              </section>
            ))
          )}
        </div>
      </BoardPanel>
    </div>
  )
}
