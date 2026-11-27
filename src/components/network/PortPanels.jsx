import { parkedLast } from '../../lib/fleet'
import { formatBits, formatDuration, formatValue } from '../../lib/format'
import { SATURATED, TOP_PORTS } from '../../lib/networkFleet'
import BoardPanel from '../BoardPanel'
import Skeleton from '../Skeleton'
import StateChip from '../StateChip'
import { ActivityIcon, PulseIcon, RouterIcon } from '../Icons'

// ---------------------------------------------------------------------------
// The network overview's three port tables: every device's ports at once.
// ---------------------------------------------------------------------------
// Each is handed its rows already folded and narrowed to the devices the page
// shows (lib/interfaces.js portsDown, busiestLinks, errorsAndDiscards), and
// the slice of the batch they came from for its loading and error state.
// Each row opens its device's page at the Interfaces panel, where the port
// is with every other port of the device.
//
// `devices` is the page's devices by id. A row of an inactive one says so
// beside the device's name and goes under every active device's row, each
// table's own order kept within the two (lib/fleet.js parkedLast) - before
// the top-N cut, so a spare's busy link never pushes a live one off the list.
// ---------------------------------------------------------------------------

/** A busier share than this is past the alert (85%) with next to no headroom. */
const NEARLY_FULL = 0.9

/**
 * The part of a panel that is not its rows: placeholders on the first
 * answer, the error, or the sentence for an empty list. Null when there are
 * rows to draw.
 */
function TableState({ batch, rows, empty }) {
  if (batch.error) return <div className="panel-empty panel-error">{batch.error}</div>
  if (!batch.answered && !rows.length) return <Skeleton rows={3} pair={false} />
  if (!rows.length) return <div className="panel-empty">{empty}</div>
  return null
}

/** The device and the port, as the first cell of every row: the way to the device's page. */
function PortCell({ row, device, onOpen, withPort = true }) {
  return (
    <th scope="row">
      <button
        type="button"
        className="net-open"
        onClick={() => onOpen(row.serverId)}
        title={`Open ${row.serverName}'s interfaces`}
      >
        <span className="net-dev">{row.serverName}</span>
        <StateChip server={device} />
        {withPort && <span className="net-port"> {row.name}</span>}
      </button>
    </th>
  )
}

/** Ports that were carrying a link in the last day and have lost it. */
export function PortsDownPanel({ rows: found, devices = null, batch, onOpen }) {
  const rows = parkedLast(found, (r) => devices?.get(r.serverId))
  const state = <TableState batch={batch} rows={rows} empty="No port has lost its link in the last day." />
  return (
    <BoardPanel className="panel net-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--net-down">
          <RouterIcon />
          <span>Ports down</span>
        </div>
        <span className="panel-sub">enabled, lost their link in the last day</span>
      </div>
      {rows.length ? (
        <div className="iface-table-wrap">
          <table className="iface-table net-table">
            <thead>
              <tr>
                <th scope="col">Device</th>
                <th scope="col">Port</th>
                <th scope="col" className="net-desc">Description</th>
                <th scope="col" className="iface-num">Down for</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <PortCell row={r} device={devices?.get(r.serverId)} onOpen={onOpen} withPort={false} />
                  <td className="net-mono">{r.name}</td>
                  <td className="net-desc">{r.alias || '—'}</td>
                  {/* Newest first; one under an hour old is the one to walk to. */}
                  <td className={`iface-num${r.downFor < 3600 ? ' net-crit' : ''}`}>
                    {r.downFor < 60 ? 'just now' : formatDuration(r.downFor)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        state
      )}
    </BoardPanel>
  )
}

const tone = (share) => (share >= NEARLY_FULL ? 'crit' : share >= SATURATED ? 'warn' : 'ok')

/** The fullest links, each as a share of its own speed. */
export function BusiestLinksPanel({ rows: found, devices = null, batch, onOpen }) {
  const rows = parkedLast(found, (r) => devices?.get(r.serverId))
  const state = <TableState batch={batch} rows={rows} empty="No link reports both its traffic and its speed." />
  return (
    <BoardPanel className="panel net-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--net-links">
          <ActivityIcon />
          <span>Busiest links</span>
        </div>
        <span className="panel-sub">share of link speed, now</span>
      </div>
      {rows.length ? (
        <div className="iface-table-wrap">
          <table className="iface-table net-table">
            <thead>
              <tr>
                <th scope="col">Device · port</th>
                <th scope="col" className="iface-num net-speed">Speed</th>
                <th scope="col" className="net-use">Use</th>
                <th scope="col" className="iface-num">
                  <span className="visually-hidden">Share</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, TOP_PORTS).map((r) => {
                const pct = Math.round(r.share * 100)
                return (
                  <tr key={r.key}>
                    <PortCell row={r} device={devices?.get(r.serverId)} onOpen={onOpen} />
                    <td className="iface-num net-speed">{r.speed != null ? formatBits(r.speed) : '—'}</td>
                    <td className="net-use">
                      <span className="net-bar" aria-hidden="true">
                        <span className={`net-bar-fill net-bar-fill--${tone(r.share)}`} style={{ width: `${Math.min(100, pct)}%` }} />
                      </span>
                    </td>
                    <td className={`iface-num${r.share >= SATURATED ? ' net-bad' : ''}`}>{pct}%</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        state
      )}
    </BoardPanel>
  )
}

/** Ports counting damaged or dropped frames over the last hour. */
export function ErrorsPanel({ rows: found, devices = null, batch, onOpen }) {
  const rows = parkedLast(found, (r) => devices?.get(r.serverId))
  const state = <TableState batch={batch} rows={rows} empty="No port has counted an error or a discard in the last hour." />
  const count = (n) => (n == null ? '0' : formatValue(n, 'count'))
  return (
    <BoardPanel className="panel net-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--net-errors">
          <PulseIcon />
          <span>Errors and discards</span>
        </div>
        <span className="panel-sub">last hour</span>
      </div>
      {rows.length ? (
        <div className="iface-table-wrap">
          <table className="iface-table net-table">
            <thead>
              <tr>
                <th scope="col">Device · port</th>
                <th scope="col" className="iface-num">Errors</th>
                <th scope="col" className="iface-num">Discards</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, TOP_PORTS).map((r) => (
                <tr key={r.key}>
                  <PortCell row={r} device={devices?.get(r.serverId)} onOpen={onOpen} />
                  <td className={`iface-num${r.errors ? ' net-bad' : ''}`}>{count(r.errors)}</td>
                  <td className={`iface-num${r.discards ? ' net-bad' : ''}`}>{count(r.discards)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        state
      )}
    </BoardPanel>
  )
}
