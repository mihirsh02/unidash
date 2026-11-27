import { useState } from 'react'
import { dialectFor, escapeRegex, foldAddresses, historyScopeFor, roleQueries } from '../metrics'
import { useQueryMany, useQueryRangeMany } from '../hooks/usePrometheus'
import { colorForLabel, formatValue } from '../lib/format'
import {
  INTERFACE_ROLES,
  busiestInterfaces,
  formatBits,
  interfaceRows,
  interfaceSummary,
  summaryText,
} from '../lib/interfaces'
import Skeleton from './Skeleton'
import TimeSeriesChart from './TimeSeriesChart'
import { RouterIcon } from './Icons'
import InfoTip from './InfoTip'

/** How many of the busiest ports the chart draws: more is a tangle of lines. */
const CHARTED = 5

/** The status word's tone: green up, red for an enabled port with no link, grey otherwise. */
const toneOf = (row) => (row.operCode === 1 ? 'up' : row.problem ? 'down' : 'off')

/**
 * A network device's interfaces: every port with its state, speed and
 * traffic, and the busiest ones charted.
 *
 * One instant batch for the table (lib/interfaces.js joins it on ifIndex),
 * then one range query for the chart, narrowed to the ports the table found
 * busiest - which is why it waits for the table's answer rather than going
 * out with it. For a device that is down, both are asked at its last scrape
 * (`asOf`), like the rest of the page.
 */
export default function InterfacesPanel({ server, rangeMinutes = 60, asOf = null }) {
  const dialect = dialectFor(server.os)
  const q = roleQueries(server)
  // Errors and discards are counted over the page's own range, so "3 errors"
  // means the same stretch of time the charts below it show.
  const range = `${Math.max(1, Math.round(rangeMinutes))}m`
  const batch = useQueryMany(
    Object.fromEntries(Object.entries(INTERFACE_ROLES).map(([key, role]) => [key, q(role, range)])),
    asOf
  )
  const rows = interfaceRows((key) => batch.rows(key).data)
  const summary = interfaceSummary(rows)
  const error = batch.rows('oper').error
  const checking = batch.loading && !rows.length

  // Virtual interfaces - VLANs, loopbacks, tunnels - are listed on request: a
  // switch can have a hundred VLAN interfaces, and they would bury its ports.
  const [showVirtual, setShowVirtual] = useState(false)
  const shown = showVirtual ? rows : rows.filter((r) => !r.virtual)

  const busiest = busiestInterfaces(rows, CHARTED).sort()
  const traffic =
    busiest.length && dialect.interfaceTraffic
      ? `round(${foldAddresses(
          dialect.interfaceTraffic({
            ...historyScopeFor(server),
            ifIndex: ['=~', busiest.map(escapeRegex).join('|')],
          })
        )}, 1)`
      : null
  const chart = useQueryRangeMany({ traffic }, rangeMinutes, asOf).rows('traffic')
  const series = chart.data.map(({ metric, points }) => {
    const name = metric.ifName || metric.ifDescr || `#${metric.ifIndex}`
    return { name, color: colorForLabel(name), points }
  })

  return (
    <section className="panel interfaces-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--targets">
          <RouterIcon />
          <span>Interfaces</span>
          {/* About the table, so with it. */}
          {!error && !checking && rows.length > 0 && (
            <InfoTip label="About interfaces">
              Enabled interfaces with no link are listed first, then the busiest. Rates are bits a
              second over the last five minutes; errors and discards are counted over the chart range.
            </InfoTip>
          )}
        </div>
        <span className={`panel-sub${summary.down ? ' iface-summary--down' : ''}`}>
          {rows.length ? summaryText(summary) : checking ? 'checking…' : 'not reporting'}
        </span>
      </div>

      {error ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : checking ? (
        <Skeleton rows={6} />
      ) : !rows.length ? (
        <div className="panel-empty reveal">
          No interfaces reported. The device may not be answering SNMP with the community
          UniDash uses, or may not implement IF-MIB.
        </div>
      ) : (
        <>
          {/* Scrolls sideways inside the card when a phone cannot fit every
              column; the page itself never does. */}
          <div className="iface-table-wrap reveal">
            <table className="iface-table">
              <thead>
                <tr>
                  <th scope="col">Interface</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="iface-num iface-speed">Speed</th>
                  <th scope="col" className="iface-num">In</th>
                  <th scope="col" className="iface-num">Out</th>
                  <th scope="col" className="iface-num" title="Over the chart range, in and out together">Errors</th>
                  <th scope="col" className="iface-num iface-discards" title="Over the chart range, in and out together">Discards</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.index} className={`iface-row iface-row--${toneOf(r)}`}>
                    <th scope="row">
                      <span className="iface-name" title={r.descr && r.descr !== r.name ? r.descr : undefined}>
                        {r.name}
                      </span>
                      {r.alias ? <span className="iface-alias">{r.alias}</span> : null}
                    </th>
                    <td>
                      <span className={`iface-state iface-state--${toneOf(r)}`}>{r.oper}</span>
                      {r.admin ? <span className="iface-admin">{r.admin}</span> : null}
                    </td>
                    <td className="iface-num iface-speed">{r.speed != null ? formatBits(r.speed) : '—'}</td>
                    <td className="iface-num">{formatBits(r.in)}</td>
                    <td className="iface-num">{formatBits(r.out)}</td>
                    <td className={`iface-num${r.errors >= 1 ? ' iface-num--bad' : ''}`}>
                      {r.errors != null ? formatValue(Math.round(r.errors), 'count') : '—'}
                    </td>
                    <td className="iface-num iface-discards">
                      {r.discards != null ? formatValue(Math.round(r.discards), 'count') : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {summary.virtual > 0 && (
            <button type="button" className="link-btn iface-toggle" onClick={() => setShowVirtual((v) => !v)}>
              {showVirtual
                ? 'Hide virtual interfaces'
                : `Show ${summary.virtual} virtual interface${summary.virtual === 1 ? '' : 's'} (VLANs, loopbacks, tunnels)`}
            </button>
          )}
        </>
      )}

      {traffic && (series.length > 0 || chart.loading) && (
        <div className="iface-chart">
          <div className="iface-chart-title">Busiest interfaces · in + out</div>
          {chart.error ? (
            <div className="panel-empty panel-error">{chart.error}</div>
          ) : (
            <TimeSeriesChart
              series={series}
              unit="bits/sec"
              height={190}
              loading={chart.loading}
              window={chart.window}
              title="Busiest interfaces"
            />
          )}
        </div>
      )}
    </section>
  )
}
