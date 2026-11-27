import { useEffect, useState } from 'react'
import { useRefresh } from '../hooks/usePrometheus'
import { EVENT_FILTERS, kindLabel, listDeviceEvents, sendTo, severityName, severityOf } from '../lib/deviceEvents'
import { formatDateTime } from '../lib/format'
import { BellIcon } from './Icons'
import InfoTip from './InfoTip'

// The list stops here; the API keeps a month and sends the newest 200.
const MAX_ROWS = 200

/**
 * What a network device said about itself: its SNMP traps and syslog lines,
 * newest first (backend/app/device_events.py). The thing a 30-second poll
 * cannot show - a port that went down and came back between two scrapes is
 * a pair of rows here and nothing at all on the Interfaces panel.
 *
 * Re-asked once a minute, like Alert history: the receiver writes as events
 * arrive, but nobody reads a device's log by the second. The Link filter is
 * asked of the API rather than applied here, so a chatty device's syslog does
 * not push its link changes out of the 200 rows it sends.
 *
 * Empty, it says how to point the device at UniDash - the address and the
 * two ports - because a device that has never been told is the usual reason.
 */
export default function DeviceEventsPanel({ server }) {
  const [filter, setFilter] = useState('all')
  const [answer, setAnswer] = useState(null)
  const [error, setError] = useState(null)
  const { at } = useRefresh()
  const minute = Math.floor(at / 60_000)

  useEffect(() => {
    const ac = new AbortController()
    listDeviceEvents(server.id, { kind: filter === 'link' ? 'link' : null }, ac.signal)
      .then((body) => {
        if (ac.signal.aborted) return
        setAnswer({ filter, ...body })
        setError(null)
      })
      .catch((err) => {
        if (ac.signal.aborted || err.name === 'AbortError') return
        setError(err.message)
      })
    return () => ac.abort()
  }, [server.id, filter, minute])

  // The rows of the filter on screen: an answer for the other filter is not
  // shown while this one is being asked.
  const current = answer && answer.filter === filter ? answer : null
  const events = current?.events || []
  const where = sendTo(answer?.receiver, typeof window !== 'undefined' ? window.location.hostname : null)
  const titleId = `events-${server.id}`

  return (
    <section className="panel events-panel" aria-labelledby={titleId}>
      <div className="panel-head">
        <div className="panel-title">
          <BellIcon />
          <span id={titleId}>Events</span>
          <InfoTip label="About device events">
            Traps and syslog this device sent to UniDash, newest first, kept for {where.retentionDays} days. A
            device sending faster than its limit has the excess counted but not stored, and a row says how many.
          </InfoTip>
        </div>
        <div className="history-range" role="group" aria-label="Which events">
          {EVENT_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`history-range-btn${f.id === filter ? ' active' : ''}`}
              aria-pressed={f.id === filter}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : !current ? (
        <div className="panel-empty">Reading this device's events…</div>
      ) : events.length === 0 ? (
        filter === 'link' ? (
          <div className="panel-empty">No port has gone down or come up in the last {where.retentionDays} days.</div>
        ) : (
          <div className="panel-empty events-empty">
            <p>Nothing received from this device in the last {where.retentionDays} days.</p>
            <p>
              To see its events here, point its SNMP traps (v1 or v2c) at{' '}
              <code>
                {where.host} udp/{where.trapPort}
              </code>{' '}
              and its syslog at{' '}
              <code>
                {where.host} udp/{where.syslogPort}
              </code>
              . It must send from an address this device is listed at; anything else is dropped.
            </p>
          </div>
        )
      ) : (
        <ul className="history-list events-list">
          {events.slice(0, MAX_ROWS).map((e) => {
            const severity = severityOf(e)
            return (
              <li key={e.id} className="history-row events-row">
                <span className={`alert-severity alert-severity-${severity}`} title={severityName(e.severity)}>
                  {kindLabel(e.kind)}
                </span>
                <span className="events-message" title={e.trap_oid || e.app || undefined}>
                  {e.message}
                </span>
                <span className="history-when">{formatDateTime(e.at)}</span>
                <span className="events-source">{e.source === 'trap' ? 'trap' : e.source === 'syslog' ? 'syslog' : 'UniDash'}</span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
