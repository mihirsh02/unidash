// The banners under the server page's header: an action the API refused,
// a maintenance window, a lifecycle state, a host that cannot be scraped,
// and the last-known-data notice that says nothing below is current.

import { formatDateTime, formatRelative } from '../../lib/format'
import { HistoryIcon } from '../Icons'

/** What the one non-default state means, said where it is acted on. */
const STATE_BANNER = {
  inactive:
    'Marked inactive: still scraped, so its metrics appear whenever it is on, but it raises no alerts at all.',
  pending:
    'This machine registered itself and is waiting for approval. It is already being scraped, but it raises no alerts and is kept apart from the fleet until someone approves it.',
  archived:
    'Archived: not scraped and hidden from the fleet. Its record, addresses and history are kept; Restore puts it back exactly as it was.',
  trashed:
    'In the trash: not scraped and hidden from the fleet. It is deleted permanently seven days after it was put here unless you restore it.',
}

export default function DetailBanners({ server, actionError, asOf, at }) {
  // Uncompiled, as it was while it was part of the page: see ServerDetail.
  'use no memo'
  return (
    <>
      {actionError && <div className="panel-error page-error">{actionError}</div>}
      {server.in_maintenance && (
        <div className="detail-banner info maint-banner">
          <strong>In maintenance</strong> until {formatDateTime(server.in_maintenance.until)}
          {server.in_maintenance.reason ? `: ${server.in_maintenance.reason}` : ''}. Its alerts are
          silenced meanwhile - they still show below and in the alert list, marked silenced.
        </div>
      )}
      {STATE_BANNER[server.state] && (
        <div className="detail-banner info">{STATE_BANNER[server.state]}</div>
      )}
      {server.status === 'down' && server.state === 'active' && (
        <div className="detail-banner">
          Prometheus cannot scrape {server.instance}
          {(server.targets?.length || 0) > 1 ? ' or any other address of this machine' : ''}
          {server.lastError ? `: ${server.lastError}` : '.'}
        </div>
      )}
      {/* Said once, at the top, for the whole page: every number and every
          chart below is from before the outage. The specs panel repeats it in
          its own words because it is also read on its own. */}
      {asOf != null && (
        <div className="detail-banner remembered">
          <HistoryIcon />
          <span>
            <strong>Showing last known data.</strong> Readings and charts below are from the final
            successful scrape at {formatDateTime(asOf * 1000)} ({formatRelative(at / 1000 - asOf)}
            ). Nothing on this page is current.
          </span>
        </div>
      )}
      {/* Not while the last-seen query is still out: until it answers, "no
          readings" would be a guess (see useFleet). */}
      {server.status === 'down' && server.lastSeen == null && !server.lastSeenPending && server.state === 'active' && (
        <div className="detail-banner info">
          No readings from this host in the last 7 days, so there is no last known state to show.
        </div>
      )}
      {server.status === 'unknown' && (
        <div className="detail-banner info">
          This target has not been scraped yet. Prometheus picks up new servers within
          about 10 seconds.
        </div>
      )}
    </>
  )
}
