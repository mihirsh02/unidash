import { useMemo } from 'react'
import { DEVICE_TYPES, deviceTypeOf } from '../lib/deviceTypes'
import { isNetworkRow } from '../lib/side'
import useAvailability from '../hooks/useAvailability'
import {
  AVAILABILITY_NOTE,
  WINDOWS,
  availabilityLevel,
  coverageText,
  downtimeText,
  formatPercent,
  groupAvailability,
  rollUp,
} from '../lib/availability'
import { isParked, stateLabel } from '../lib/fleet'
import useAuth from '../hooks/useAuth'
import GatedAction from './GatedAction'
import { BackIcon } from './Icons'
import MonthlyReport from './MonthlyReport'

/** One window's cell: the figure, and under it how long the server was down. */
function Figure({ a, window: w }) {
  if (!a) return <td className="availability-cell is-empty">—</td>
  const level = availabilityLevel(a)
  const covered = coverageText(a, w.seconds)
  return (
    <td className={`availability-cell${level ? ` is-${level}` : ''}`}>
      <span className="availability-value">{formatPercent(a.percent)}</span>
      <span className="availability-down">{[downtimeText(a), covered].filter(Boolean).join(' · ')}</span>
    </td>
  )
}

/**
 * "Availability": every machine this account can see, with how much of the
 * last 7 and 30 days it answered, rolled up per domain and for the fleet.
 * Reached from the rail; the server page shows the same two figures for one
 * machine. The queries are the API's to scope, as every other query is.
 *
 * "Monthly report" in the heading downloads a calendar month's figures as a
 * workbook (MonthlyReport.jsx) - signed in only, as the fleet's Export data is.
 */
export default function AvailabilityView({ servers, domains = [], onOpenServer, onBack }) {
  const { byServer, loading, error } = useAvailability()
  const { authenticated } = useAuth()
  // The network side lists devices, which have no domain: they are rolled
  // up by kind of device instead, in the types' own order. The two sides are
  // disjoint, so a list that is all devices is the network side's.
  const devices = servers.length > 0 && servers.every(isNetworkRow)
  const noun = devices ? 'device' : 'server'
  const groups = useMemo(() => {
    if (devices) {
      const kinds = DEVICE_TYPES.map((t) => ({ id: t.key, name: t.plural }))
      return groupAvailability(servers.map((s) => ({ ...s, domain: deviceTypeOf(s) })), kinds, byServer, { keepOrder: true })
    }
    return groupAvailability(servers, domains, byServer)
  }, [devices, servers, domains, byServer])
  const fleet = useMemo(
    () => Object.fromEntries(WINDOWS.map((w) => [w.id, rollUp(servers.map((s) => byServer[s.id]?.[w.id]))])),
    [servers, byServer]
  )

  return (
    <div className="availability-view">
      <div className="availability-view-head">
        <button type="button" className="icon-btn" onClick={onBack} title="Back to fleet" aria-label="Back to fleet">
          <BackIcon />
        </button>
        <h2>Availability</h2>
        {loading && <span className="panel-loading">loading…</span>}
        <GatedAction gated={!authenticated}>
          <MonthlyReport />
        </GatedAction>
      </div>

      <section className="panel availability-panel availability-fleet" aria-label="Fleet availability">
        <div className="availability-figures">
          {WINDOWS.map((w) => {
            const a = fleet[w.id]
            const level = availabilityLevel(a)
            return (
              <div key={w.id} className={`availability-figure${level ? ` is-${level}` : ''}`}>
                <span className="availability-window">Fleet, {w.label}</span>
                <span className="availability-value">{a ? formatPercent(a.percent) : '—'}</span>
                <span className="availability-down">{a ? downtimeText(a).replace(/^down/, 'down in all') : ''}</span>
              </div>
            )
          })}
        </div>
        <p className="availability-note">{AVAILABILITY_NOTE}</p>
      </section>

      {error && <div className="panel-error page-error">{error}</div>}

      <div className="panel availability-table-panel">
        <table className="availability-table">
          <thead>
            <tr>
              <th scope="col">Server</th>
              {WINDOWS.map((w) => (
                <th key={w.id} scope="col" className="num">
                  {w.label}
                </th>
              ))}
            </tr>
          </thead>
          {groups.map((g) => (
            <tbody key={g.key || 'none'}>
              <tr className="availability-domain">
                <th scope="rowgroup">
                  {g.name}
                  <span className="availability-count">
                    {g.servers.length} {noun}{g.servers.length === 1 ? '' : 's'}
                  </span>
                </th>
                {WINDOWS.map((w) => (
                  <Figure key={w.id} a={g.total[w.id]} window={w} />
                ))}
              </tr>
              {g.servers.map((s) => (
                <tr key={s.id}>
                  <th scope="row">
                    <button type="button" className="link-btn" onClick={() => onOpenServer?.(s.id)}>
                      {s.name}
                    </button>
                    {isParked(s) && <span className="availability-state">{stateLabel(s)} · not counted</span>}
                  </th>
                  {WINDOWS.map((w) => (
                    <Figure key={w.id} a={byServer[s.id]?.[w.id]} window={w} />
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
        {servers.length === 0 && <div className="panel-empty">No servers to show.</div>}
      </div>
    </div>
  )
}
