import { useLayoutEffect, useRef } from 'react'
import { REFRESH_INTERVALS, TIME_RANGES } from '../config'
import { useConnection, useRefresh } from '../hooks/usePrometheus'
import FleetToolbar from './FleetToolbar'
import NotificationsMenu from './NotificationsMenu'
import SideSwitch from './SideSwitch'
import UserMenu from './UserMenu'
import { RefreshIcon } from './Icons'

/**
 * The top bar: session, connection, time controls, and — on the fleet page —
 * the list controls for the grid below.
 *
 * Two rows rather than one. Everything here was competing for the same line,
 * and the two halves answer different questions: the upper row is about this
 * session and this browser ("am I signed in, is Prometheus answering, what
 * window am I looking at"), the lower one is about the list underneath it
 * ("which of these servers do I want to see"). The lower row appears only on
 * the fleet page, because filters for a grid that is not on screen are noise.
 *
 * The Servers | Network switch comes first in the upper row, before the
 * clock, on every page, for an account that has both sides; on the network
 * side a violet line under the bar says which side this is even when the
 * switch has scrolled out of mind.
 */
export default function Header({
  view,
  // Range and refresh interval: { rangeMinutes, onRangeChange, refreshMs,
  // onRefreshChange, onManualRefresh }.
  refresh,
  // The account menu: { onSignIn, onChangePassword, onAdminPanel, onManageUsers,
  // onTour, configProblems } - the last counted on the Admin panel entry.
  account,
  // Fleet list controls, handed to the toolbar row as they are - its props.
  filters,
  // For the bell: what is firing, what awaits approval or deletion, and the
  // way to it. { fleet, onStatusFilter, activeAlerts }.
  bell,
  // The line under the header while the page is showing old data, or null.
  staleLine = null,
  // The dashboard's side: { side, canSwitch, onSwitch } (hooks/useSide.js).
  // Without it, or for an account held to one side, no switch is drawn.
  sides = null,
}) {
  const { rangeMinutes, onRangeChange, refreshMs, onRefreshChange, onManualRefresh } = refresh
  const { at } = useRefresh()
  const { error, unreachable } = useConnection()
  const headerRef = useRef(null)

  // The bar's height, published as --topbar-height on <html> for whatever
  // else sticks at the top of the page and has to stick just under the bar
  // rather than under it: the edit bar (editmode.css) and the audit log's
  // header row (App.css). Watched, not assumed: two rows on an overview, one
  // on the other pages, one wrapped row or more on a phone, and it changes
  // when an error line or the stale-data line arrives.
  useLayoutEffect(() => {
    const bar = headerRef.current
    if (!bar) return undefined
    const root = document.documentElement
    // The bar floats a little way down from the top (theme.css), and that
    // offset is part of what has to be cleared.
    const measure = () => {
      const offset = parseFloat(getComputedStyle(bar).top) || 0
      root.style.setProperty('--topbar-height', `${Math.round(bar.getBoundingClientRect().height + offset)}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    return () => {
      observer.disconnect()
      root.style.removeProperty('--topbar-height')
    }
  }, [])

  return (
    <header ref={headerRef} className={sides?.side === 'network' ? 'topbar topbar--network' : 'topbar'}>
      <div className="topbar-row topbar-row--session">
        {/* The side first, then the clock: which half of the fleet this is
            comes before how fresh it is. */}
        {sides?.canSwitch && <SideSwitch side={sides.side} onSwitch={sides.onSwitch} />}

        <span className="last-updated">
          {new Date(at).toLocaleTimeString()}
          {refreshMs ? '' : ' · auto off'}
        </span>

        {/* Not shown when the "error" is simply that nobody is signed in.
            /prom needs a session now, so a signed-out browser produces one of
            these on every refresh - and a red band across the top of the page
            for an expected, correct state is how a dashboard teaches people to
            ignore its warnings. The panels that need a session say so where
            they are. */}
        {/* Pushes everything after it to the right edge. */}
        <div className="topbar-spacer" />

        <label className="control">
          <span className="control-label">Range</span>
          <select name="range" value={rangeMinutes} onChange={(e) => onRangeChange(Number(e.target.value))}>
            {TIME_RANGES.map((r) => (
              <option key={r.minutes} value={r.minutes}>
                {r.label}
              </option>
            ))}
          </select>
        </label>

        <label className="control">
          <span className="control-label">Refresh</span>
          <select name="refresh" value={refreshMs} onChange={(e) => onRefreshChange(Number(e.target.value))}>
            {REFRESH_INTERVALS.map((r) => (
              <option key={r.ms} value={r.ms}>
                {r.label}
              </option>
            ))}
          </select>
        </label>

        <button type="button" className="icon-btn" onClick={onManualRefresh} title="Refresh now" aria-label="Refresh now">
          <RefreshIcon />
        </button>

        {/* What has fired, with an unread badge - see NotificationsMenu. */}
        <NotificationsMenu
          fleet={bell.fleet}
          onStatusFilter={bell.onStatusFilter}
          activeAlerts={bell.activeAlerts}
        />
        <UserMenu
          onSignIn={account.onSignIn}
          onChangePassword={account.onChangePassword}
          onAdminPanel={account.onAdminPanel}
          onManageUsers={account.onManageUsers}
          onTour={account.onTour}
          configProblems={account.configProblems}
        />
      </div>

      {/* Nor when the stale-data line below already says it: one warning
          about one outage, not two. A row of the header's own, between the
          session row and the filters, so it pushes the rows under it down
          rather than painting over the search box and the domain filter -
          which is what it did as an absolutely positioned child of the
          session row. */}
      {error && !unreachable && !/sign in/i.test(String(error)) && (
        <div className="topbar-error">{error}</div>
      )}

      {(view === 'fleet' || view === 'network') && (
        <div className="topbar-row topbar-row--filters">
          <FleetToolbar {...filters} />
        </div>
      )}

      {/* The API or Prometheus has stopped answering, and what is on screen
          is the last copy that arrived. Part of the header, so it stays in
          view while the page scrolls, and only there while it is true: the
          normal page has no empty row waiting for it. */}
      {staleLine && <div className="stale-banner">{staleLine}</div>}
    </header>
  )
}
