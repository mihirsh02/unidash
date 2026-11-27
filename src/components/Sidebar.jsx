import { useEffect, useRef, useState } from 'react'
import { SERVER_STATES, STATUS_TEXT } from '../lib/fleet'
import { FOCUS_ALL, typeFocus } from '../lib/side'
import useAuth from '../hooks/useAuth'
import useStoredState from '../hooks/useStoredState'
import GatedAction from './GatedAction'
import ServerMenu from './ServerMenu'
import { ActivityIcon, BoltIcon, ChevronIcon, KeyIcon, PinIcon, PlusIcon, QueryIcon, SearchIcon, TrashIcon } from './Icons'
import useBoardLayout from '../hooks/useBoardLayout'
import { boardScopeOf } from '../lib/board'
import { EditLayoutButton } from './BoardControls'

// The rollup's rows: the three scrape statuses and the parked states, with
// the labels the rest of the dashboard uses for them. Their order in the
// rail is the reader's to set (see below); this is the default: what is
// wrong, then what is fine, then what is still arriving, then the parked
// states in the order they tend to need attention. Archived is last because
// it is the only way into the archive, not a state of the fleet. The trash
// has its own entry at the foot of the dock rather than a row here.
const STATUS_ROWS = {
  down: STATUS_TEXT.down,
  up: STATUS_TEXT.up,
  unknown: STATUS_TEXT.unknown,
  pending: SERVER_STATES.pending.label,
  inactive: SERVER_STATES.inactive.label,
  archived: SERVER_STATES.archived.label,
}
const DEFAULT_ORDER = Object.keys(STATUS_ROWS)

// A stored order is only trusted if it is exactly the set of rows this build
// knows: an older build's list would otherwise drop a row, or show one that
// no longer exists.
const isOrder = (value) =>
  Array.isArray(value) &&
  value.length === DEFAULT_ORDER.length &&
  DEFAULT_ORDER.every((key) => value.includes(key))

function moved(order, key, delta) {
  const from = order.indexOf(key)
  const to = from + delta
  if (from < 0 || to < 0 || to >= order.length) return order
  const next = [...order]
  next.splice(from, 1)
  next.splice(to, 0, key)
  return next
}

// How long the dock lingers after the pointer leaves it, before it slides
// back off the edge: long enough to forgive a pointer that overshoots on its
// way to a tooltip, short enough that it is gone by the time you read.
const HIDE_AFTER_MS = 450

/**
 * The dock: where you are, what you are looking at, and the fleet's shape.
 *
 * A column of icons that waits off the left edge of the screen and slides in
 * when the pointer reaches that edge (or focus does), so the board has the
 * whole width the rest of the time. Each icon keeps its words - they are its
 * accessible name, and are drawn as a tooltip beside it. On a phone there is
 * no edge to reach for, so the dock sits along the bottom instead (App.css).
 *
 * The fleet status rollup does not fit a column of icons, so it folds into
 * one: a ring of the healthy share, which opens the rollup beside the dock.
 * The dock stays out while that is open.
 *
 * On the network side (`network` given) the same dock counts devices rather
 * than servers - the rollup over the network devices alone, then the types
 * the fleet has, each with its count and each a filter - and its way in is
 * Add device. Scan network and Enrolment codes are not offered there: the
 * scan looks for exporters over TCP where a device answers SNMP over UDP,
 * and nothing enrols a switch.
 */
export default function Sidebar({
  fleet,
  summary,
  view,
  selectedId,
  statusFilter,
  onStatusFilter,
  onSelectServer,
  onShowFleet,
  onShowHome,
  onShowQuery,
  onShowAvailability,
  onAddServer,
  onScan,
  onEnrolmentCodes,
  // The network side's rail: { types, focus, onFocus, onAddDevice }, where
  // `types` is lib/side.js typeGroups over the devices. Null on the server
  // side, which is drawn exactly as it always was.
  network = null,
}) {
  const noun = network ? 'devices' : 'servers'
  // Adding a server rewrites Prometheus' service discovery, so the button
  // follows whether this browser is allowed to do that.
  const { canWrite, isAdmin, adminsServers, authenticated } = useAuth()

  // The rollup's order, remembered per browser like the other view settings.
  // Whoever runs the wall decides what belongs at the top.
  const [order, setOrder] = useStoredState('statusOrder', DEFAULT_ORDER, isOrder)
  const [reordering, setReordering] = useState(false)
  // Out (on screen) or tucked away, and whether the rollup is open beside it.
  const [out, setOut] = useState(false)
  // Pinned, it stays out and the page makes room for it (App.css).
  const [pinned, setPinned] = useStoredState('dockPinned', false, (v) => typeof v === 'boolean')
  const [statusOpen, setStatusOpen] = useState(false)
  const dockRef = useRef(null)
  const hideTimer = useRef(null)

  const show = () => {
    clearTimeout(hideTimer.current)
    setOut(true)
  }
  const hide = () => {
    clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => setOut(false), HIDE_AFTER_MS)
  }
  useEffect(() => () => clearTimeout(hideTimer.current), [])

  // The rollup closes on a press anywhere else, and the dock goes with it.
  useEffect(() => {
    if (!statusOpen) return undefined
    const onDown = (e) => {
      if (dockRef.current?.contains(e.target)) return
      setStatusOpen(false)
      setReordering(false)
      clearTimeout(hideTimer.current)
      hideTimer.current = setTimeout(() => setOut(false), HIDE_AFTER_MS)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [statusOpen])

  // Edit layout arranges the board of the page on screen. Going to another
  // page ends edit mode, so it is not found still on the way back; going from
  // one server to another keeps it, since it is the same board.
  const scope = boardScopeOf(view)
  const stopEditing = useBoardLayout()?.stopEditing
  useEffect(() => {
    stopEditing?.()
  }, [scope, stopEditing])

  const healthy = summary.live ? Math.round(((summary.up || 0) / summary.live) * 100) : 100

  return (
    <>
      {/* The strip along the left edge that calls the dock out. */}
      <div className="dock-hot" aria-hidden="true" onMouseEnter={show} />
      <aside
        ref={dockRef}
        className={`sidebar dock${out || statusOpen || pinned ? ' is-out' : ''}${pinned ? ' is-pinned' : ''}`}
        onMouseEnter={show}
        onMouseLeave={() => !statusOpen && hide()}
        onFocus={show}
        onBlur={(e) => !statusOpen && !e.currentTarget.contains(e.relatedTarget) && hide()}
      >
        {/* The way back to the start: the whole fleet, every filter dropped. */}
        <button type="button" className="sidebar-brand" onClick={onShowHome} title="Fleet overview, unfiltered">
          <span className="brand-mark">
            <BoltIcon />
          </span>
          <span className="dock-tip">
            <span className="brand-name">UniDash</span>
            <span className="brand-sub">Infrastructure monitoring</span>
          </span>
        </button>

        {/* The one place to pick a machine, and the way back to the overview. */}
        <div className="sidebar-picker">
          <ServerMenu
            fleet={fleet}
            selectedId={selectedId}
            view={view}
            onSelectServer={onSelectServer}
            onShowFleet={onShowFleet}
            network={Boolean(network)}
          />
        </div>

        <nav className="sidebar-nav">
          {/* Every server's share of the last 7 and 30 days, by domain. For
              anyone signed in - the figures come back scoped to what the
              account can see, like every other query - and not for a
              signed-out browser, which cannot ask Prometheus anything. */}
          {authenticated && onShowAvailability && (
            <button
              type="button"
              className={`nav-item ${view === 'availability' ? 'active' : ''}`}
              onClick={onShowAvailability}
            >
              <ActivityIcon />
              <span className="dock-tip">Availability</span>
            </button>
          )}
          {/* Admins only. A raw PromQL box reaches every series Prometheus
              holds, including machines outside a viewer's domains, so offering
              it to a viewer would undo the whole point of the grant. It is
              hidden rather than disabled: there is nothing a viewer could do
              with it even if it were there. */}
          {isAdmin && (
            <button
              type="button"
              className={`nav-item ${view === 'promql' ? 'active' : ''}`}
              onClick={onShowQuery}
            >
              <QueryIcon />
              <span className="dock-tip">PromQL</span>
            </button>
          )}
        </nav>

        <span className="dock-rule" />
        <div className="dock-status">
          <button
            type="button"
            className={`dock-orb${statusOpen ? ' open' : ''}`}
            onClick={() => setStatusOpen((v) => !v)}
            aria-expanded={statusOpen}
            aria-controls="dock-rollup"
            style={{ '--healthy': healthy }}
          >
            <span className="dock-orb-ring" />
            <span className="dock-tip">
              {network ? 'Devices' : 'Fleet status'} · {summary.up || 0} of {summary.live || 0} healthy
            </span>
          </button>
          <div id="dock-rollup" className="dock-flyout" data-open={statusOpen ? 'yes' : 'no'}>
            <div className="sidebar-section-label sidebar-section-label--row">
              <span>{network ? 'Devices' : 'Fleet status'}</span>
              {/* One toggle, not a settings page: reordering is a rare act, and the
                  arrows it reveals would only clutter the rows the rest of the time. */}
              <button
                type="button"
                className={`link-btn rollup-reorder ${reordering ? 'is-on' : ''}`}
                onClick={() => setReordering((on) => !on)}
                aria-pressed={reordering}
                title={reordering ? 'Finish reordering' : 'Change the order of these rows'}
              >
                {reordering ? 'Done' : 'Reorder'}
              </button>
            </div>

            {/* Each tally is also the filter for its category. Clicking the active
                one clears it, so the rollup is its own way back to the whole fleet.
                An empty category is disabled — selecting it could only ever produce
                an empty grid. While reordering, the rows stop being filters and the
                arrows take the count's place. */}
            <div className={`status-rollup ${reordering ? 'is-reordering' : ''}`}>
              {order.map((key, i) => {
                const label = STATUS_ROWS[key]
                const count = summary[key] || 0
                const active = statusFilter === key
                if (reordering) {
                  return (
                    <div key={key} className="status-row status-row--reorder">
                      <span className={`status-dot dot-${key}`} />
                      <span className="status-row-label">{label}</span>
                      <span className="status-row-arrows">
                        <button
                          type="button"
                          className="icon-btn status-row-arrow"
                          onClick={() => setOrder(moved(order, key, -1))}
                          disabled={i === 0}
                          aria-label={`Move ${label} up`}
                          title="Move up"
                        >
                          <ChevronIcon className="chevron-up" />
                        </button>
                        <button
                          type="button"
                          className="icon-btn status-row-arrow"
                          onClick={() => setOrder(moved(order, key, 1))}
                          disabled={i === order.length - 1}
                          aria-label={`Move ${label} down`}
                          title="Move down"
                        >
                          <ChevronIcon className="chevron-down" />
                        </button>
                      </span>
                    </div>
                  )
                }
                return (
                  <button
                    key={key}
                    type="button"
                    className={`status-row ${count ? '' : 'is-zero'} ${active ? 'is-active' : ''}`}
                    disabled={count === 0}
                    aria-pressed={active}
                    title={
                      count === 0
                        ? `No ${noun} are ${label.toLowerCase()}`
                        : active
                          ? `Show all ${noun}`
                          : `Show only the ${count} ${label.toLowerCase()}`
                    }
                    onClick={() => onStatusFilter(active ? 'all' : key)}
                  >
                    <span className={`status-dot dot-${key}`} />
                    <span className="status-row-label">{label}</span>
                    <span className="status-row-count">{count}</span>
                  </button>
                )
              })}
              {reordering && order.join() !== DEFAULT_ORDER.join() && (
                <button
                  type="button"
                  className="link-btn rollup-reset"
                  onClick={() => setOrder(DEFAULT_ORDER)}
                >
                  Reset to default order
                </button>
              )}
            </div>

            {/* The kinds of device the network has, and only those: a type with
                no device is not named anywhere on this side. Each row narrows the
                page to its devices, and pressed again lets them all back. */}
            {network && network.types.length > 0 && (
              <>
                <div className="sidebar-section-label">
                  <span>Types</span>
                </div>
                <div className="status-rollup type-rollup">
                  {network.types.map((t) => {
                    const id = typeFocus(t.key)
                    const active = network.focus === id
                    return (
                      <button
                        key={t.key}
                        type="button"
                        className={`status-row type-row ${active ? 'is-active' : ''}`}
                        aria-pressed={active}
                        title={active ? 'Show every device' : `Show only the ${t.servers.length} ${t.plural.toLowerCase()}`}
                        onClick={() => network.onFocus(active ? FOCUS_ALL : id)}
                      >
                        <span className="status-dot dot-type" />
                        <span className="status-row-label">{t.plural}</span>
                        <span className="status-row-count">{t.servers.length}</span>
                      </button>
                    )
                  })}
                </div>
              </>
            )}
          </div>
        </div>

        {/* The ways in. GatedAction renders its children bare, so they are
            this group's items directly, and an account shown none of them
            leaves an empty group that App.css collapses. */}
        <div className="sidebar-actions">
          {network ? (
            <GatedAction gated={!canWrite}>
              <button
                type="button"
                className="ghost-btn sidebar-add"
                onClick={network.onAddDevice}
                title="Add a switch, router, firewall or other network device"
              >
                <PlusIcon />
                <span className="dock-tip">Add device</span>
              </button>
            </GatedAction>
          ) : (
            <GatedAction gated={!canWrite}>
              <button
                type="button"
                className="ghost-btn sidebar-add"
                onClick={onAddServer}
                title="Add a server to the fleet"
              >
                <PlusIcon />
                <span className="dock-tip">Add server</span>
              </button>
            </GatedAction>
          )}
          {/* The other way in: sweep a range for machines already running an
              exporter and add the ones that are not here yet. */}
          {!network && (
            <GatedAction gated={!canWrite}>
              <button
                type="button"
                className="ghost-btn sidebar-add sidebar-scan"
                onClick={onScan}
                title="Find machines on the network that run an exporter"
              >
                <SearchIcon />
                <span className="dock-tip">Scan network</span>
              </button>
            </GatedAction>
          )}
          {/* The third way in: a machine that installs the agent itself and
              enrols with a one-time code. Hidden rather than gated for
              everyone else: issuing codes is the servers side's admin's act -
              the Super Admin's or the Server admin's, since a code enrols a
              server and never a network device - and the API refuses anyone
              else (require_servers_admin). */}
          {adminsServers && onEnrolmentCodes && !network && (
            <button
              type="button"
              className="ghost-btn sidebar-add sidebar-enrol"
              onClick={onEnrolmentCodes}
              title="Issue a one-time code an agent installer enrols with"
            >
              <KeyIcon />
              <span className="dock-tip">Enrolment codes</span>
            </button>
          )}
        </div>

        {/* Arranging the page on screen, on the pages that have a board. */}
        {scope && <EditLayoutButton scope={scope} />}

        {/* The trash, at the foot of the dock: servers on their way out, deleted
            for good seven days after they were put here unless restored. It is
            the only place they appear, so it is always shown, even empty. */}
        <span className="dock-rule" />
        <button
          type="button"
          className={`nav-item sidebar-trash ${statusFilter === 'trashed' ? 'active' : ''}`}
          onClick={() => onStatusFilter(statusFilter === 'trashed' ? 'all' : 'trashed')}
          aria-pressed={statusFilter === 'trashed'}
          title={
            summary.trashed
              ? `${summary.trashed} ${summary.trashed === 1 ? noun.slice(0, -1) : noun} in the trash, deleted after 7 days`
              : 'Nothing in the trash'
          }
        >
          <TrashIcon />
          <span className="dock-tip">Trash</span>
          {summary.trashed > 0 && <span className="dock-count">{summary.trashed}</span>}
        </button>
        <button
          type="button"
          className={`nav-item dock-pin${pinned ? ' active' : ''}`}
          onClick={() => setPinned((v) => !v)}
          aria-pressed={pinned}
          title={pinned ? 'Unpin: the dock hides at the edge again' : 'Pin the dock open'}
        >
          <PinIcon />
          <span className="dock-tip">{pinned ? 'Unpin' : 'Pin'}</span>
        </button>
      </aside>
    </>
  )
}
