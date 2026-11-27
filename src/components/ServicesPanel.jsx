import { useState } from 'react'
import { dialectFor, fleetQuery, roleQueries } from '../metrics'
import { useQueryMany } from '../hooks/usePrometheus'
import Skeleton from './Skeleton'
import { groupByServer, isParked, parkedLast, sortServiceUsage, valueByServer } from '../lib/fleet'
import { formatBytes, formatValue } from '../lib/format'
import FindingItems from './FindingItems'
import HostRow from './HostRow'
import { PulseIcon } from './Icons'
import BoardPanel from './BoardPanel'

/** How many units to name per host before collapsing the rest into a count. */
const NAMES_SHOWN = 5

/**
 * What to call the thing that is not running.
 *
 * Windows gives a service's `display_name` ("SQL Server (MSSQLSERVER)") as well
 * as its short `name` ("MSSQLSERVER"); systemd has only the unit name. Prefer
 * whichever is friendlier and fall back to the other.
 */
function unitName(metric) {
  return metric.display_name || metric.name || 'unknown unit'
}

function ServiceItem({ metric }) {
  // systemd labels units by type (service, timer, socket, mount); Windows has
  // no equivalent, and "not running" is already said by the host's chip.
  const type = metric.type || ''

  return (
    <>
      <span className="finding-title" title={metric.name || unitName(metric)}>
        {unitName(metric)}
      </span>
      {type ? <span className="finding-tag">{type}</span> : null}
    </>
  )
}

// Keyed by the unit's own name, which the exporter always sets; the position
// is the fallback for a series that somehow lacks it, because unitName's
// "unknown unit" placeholder would repeat and collide.
const ServiceItems = ({ items, limit }) => (
  <FindingItems
    items={items}
    limit={limit}
    keyOf={(m, i) => m.name || m.display_name || i}
    render={(m) => <ServiceItem metric={m} />}
    moreLabel="more not running"
  />
)

// A <details> that opens under the pointer. A click still toggles it the
// native way; one made with a click stays open when the pointer leaves.
const openOnHover = (e) => {
  if (!e.currentTarget.open) {
    e.currentTarget.open = true
    e.currentTarget.dataset.hover = '1'
  }
}
const closeOnLeave = (e) => {
  if (e.currentTarget.dataset.hover) {
    e.currentTarget.open = false
    delete e.currentTarget.dataset.hover
  }
}

function hostChip({ failing, watched }) {
  if (watched == null && failing === 0) return 'not reporting'
  if (failing === 0) return 'all running'
  return `${failing} not running`
}

function HostServices({ server, items, watched }) {
  const failing = items.length
  const silent = watched == null && failing === 0
  const label = dialectFor(server.os).servicesLabel

  return (
    <HostRow
      tone={silent ? 'unknown' : failing ? 'pending' : 'clean'}
      name={server.name}
      address={server.instance}
      server={server}
      chip={hostChip({ failing, watched })}
      aside={watched != null ? `of ${watched} ${label}` : ''}
    >
      {failing > 0 ? (
        // Collapsed to begin with: the chip already says how many; the names
        // show while the pointer is over the row (and stay on a click, for a
        // touch screen) rather than as a block on every page load.
        <details className="services-down" onMouseEnter={openOnHover} onMouseLeave={closeOnLeave}>
          <summary>
            {failing} {label} not running
          </summary>
          <ServiceItems items={items} limit={NAMES_SHOWN} />
        </details>
      ) : silent ? (
        <div className="finding-note">
          {server.os === 'windows' ? (
            <>
              No service data from this host yet: the agent publishes it on every scrape, so
              Prometheus has not reached the machine.
            </>
          ) : (
            <>
              No unit data from this host yet: the agent reads systemd on every scrape, so
              either Prometheus has not reached the machine or it does not run systemd.
            </>
          )}
        </div>
      ) : null}
    </HostRow>
  )
}

/**
 * One clickable column heading.
 *
 * `aria-sort` is not used: it means something only inside a real table, and
 * this list is built from <li>s. The direction goes in the accessible name
 * instead, which is what a screen reader will actually read out.
 */
function SortHeader({ label, column, sort, onSort, start = false }) {
  const active = sort.key === column
  const direction = sort.dir === 'asc' ? 'ascending' : 'descending'
  return (
    <button
      type="button"
      className={`service-sort${active ? ' active' : ''}${start ? ' service-sort--start' : ''}`}
      onClick={() => onSort(column)}
      aria-label={
        active
          ? `${label}, sorted ${direction}. Click to reverse.`
          : `Sort by ${label}`
      }
      title={active ? `Sorted by ${label}, ${direction}` : `Sort by ${label}`}
    >
      {label}
      {/* A caret only on the column doing the sorting; a row of arrows on
          every heading is noise on a panel that is mostly read, not driven. */}
      <span className="service-sort-caret" aria-hidden="true">
        {active ? (sort.dir === 'asc' ? '▲' : '▼') : ''}
      </span>
    </button>
  )
}

/**
 * Services and systemd units that should be running and are not.
 *
 * The two exporters answer the same question in different words: Windows knows
 * which services are set to start automatically, systemd knows which units have
 * failed. `servicesFailing` is that question per dialect, so one query covers a
 * mixed fleet, and the panel never has to know which exporter a host runs.
 *
 * Note the deliberate asymmetry with the fleet grid: this query returns only
 * the problems. A host runs a couple of hundred services and none of them are
 * worth a row in the browser while they are healthy.
 */
export default function ServicesPanel({ fleet, shown = null }) {
  // Hosts whose dialect can answer at all — SNMP devices have no services.
  // The queries cover the whole fleet either way, so narrowing the grid does
  // not re-fetch; only which rows are drawn changes.
  const canAnswer = (server) => dialectFor(server.os).servicesFailing
  const hosts = (shown || fleet).filter(canAnswer)
  const any = hosts.length > 0

  const batch = useQueryMany(
    any ? { failing: fleetQuery('servicesFailing'), watched: fleetQuery('servicesWatched') } : {}
  )
  const failing = batch.rows('failing')
  const watched = batch.rows('watched')

  const byHost = groupByServer(failing.data)
  const watchedBy = valueByServer(watched.data)
  // The header counts active hosts only. An inactive one is still listed -
  // last, marked - but what is not running on a machine switched off is not
  // a problem, so it is not in "N not running" or in the hosts it is out of.
  const parkedIds = new Set(fleet.filter(isParked).map((s) => s.id))
  const counted = hosts.filter((s) => !isParked(s))
  const total = failing.data.filter((r) => !parkedIds.has(r.metric?.server_id)).length
  const error = failing.error || watched.error
  const loading = failing.loading || watched.loading

  // Only hosts with something to say: a service that should be running and
  // is not, or no service data at all. A host where everything runs is the
  // normal case and a row saying so on every machine is what makes the panel
  // stop being read. The header still counts them.
  // In the grid's order when the grid has one (its sort and grouping are the
  // user's choice); worst first otherwise. Either way an inactive machine's
  // row goes under every active one's (parkedLast).
  const found = hosts.filter((s) => (byHost.get(s.id)?.length || 0) > 0 || watchedBy.get(s.id) == null)
  if (!shown) {
    found.sort((a, b) => {
      const byFailing = (byHost.get(b.id)?.length || 0) - (byHost.get(a.id)?.length || 0)
      return byFailing || a.name.localeCompare(b.name)
    })
  }
  const rows = parkedLast(found)
  const clean = counted.length - rows.filter((s) => !isParked(s)).length

  return (
    <BoardPanel className="panel panel--wide">
      <div className="panel-head">
        <div className="panel-title panel-title--services">
          <PulseIcon />
          <span>Services</span>
        </div>
        {any && !error ? (
          <div className="panel-stats">
            <span className={`panel-summary ${total ? 'pending' : 'clean'}`}>
              {total ? `${total} not running` : 'all running'}
            </span>
            <span className="panel-sub">
              {clean > 0 ? `${clean} of ${counted.length} all running` : `${counted.length} ${counted.length === 1 ? 'host' : 'hosts'}`}
            </span>
          </div>
        ) : (
          <span className="panel-sub">service · systemd collectors</span>
        )}
      </div>

      <div className="host-list">
        {!any ? (
          <div className="panel-empty">No hosts in the fleet report services</div>
        ) : error ? (
          <div className="panel-empty panel-error">{error}</div>
        ) : loading && !failing.data.length && !watched.data.length ? (
          <div className="panel-empty">Checking services…</div>
        ) : rows.length === 0 ? (
          <div className="panel-empty">
            Everything that should be running is running on all {hosts.length} hosts.
          </div>
        ) : (
          rows.map((server) => (
            <HostServices
              key={server.id}
              server={server}
              items={byHost.get(server.id) || []}
              watched={watchedBy.get(server.id) ?? null}
            />
          ))
        )}
      </div>
    </BoardPanel>
  )
}

/** The same question for one machine, for its detail page. */
export function ServerServices({ server }) {
  const dialect = dialectFor(server.os)
  // By server id, which every one of this machine's targets carries - the
  // agent's port and any second address the machine is reachable at.
  const q = roleQueries(server)
  const batch = useQueryMany({
    failing: q('servicesFailing'),
    watched: q('servicesWatched'),
    running: q('usageList'),
    cpu: q('usageCpu'),
    memory: q('usageMemory'),
  })
  const failing = batch.rows('failing')
  const watched = batch.rows('watched')
  const running = batch.rows('running')
  const cpu = batch.rows('cpu')
  const memory = batch.rows('memory')

  const items = failing.data.map((row) => row.metric)
  const count = watched.data.length ? watched.data[0].value : null
  const error = failing.error || watched.error
  // Still asking, with nothing to show yet. "No unit data" is a verdict about
  // the host; it must not be shown for the quarter-second before the answer.
  const checking = batch.loading && !failing.data.length && !watched.data.length && !running.data.length

  // Every usage series is keyed by the same label the list is: the service's
  // short name on Windows, the process group's name on Linux.
  const key = dialect.usageKey || 'name'
  const cpuFor = new Map(cpu.data.map((row) => [row.metric[key], row.value]))
  const memoryFor = new Map(memory.data.map((row) => [row.metric[key], row.value]))

  // Which column the reader has chosen, and which way. CPU descending is the
  // default because a list of 120 services is only useful if the ones worth
  // looking at are at the top.
  const [sort, setSort] = useState({ key: 'cpu', dir: 'desc' })
  const sortBy = (key) =>
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : // A new column starts the way that column is usually read: names
          // from A, numbers from the biggest.
          { key, dir: key === 'name' ? 'asc' : 'desc' }
    )

  const live = sortServiceUsage(
    running.data.map((row) => ({
      name: row.metric[key],
      label: row.metric[key] ? unitName({ ...row.metric, name: row.metric[key] }) : unitName(row.metric),
      type: row.metric.type || '',
      // How many processes are in this group - meaningless for a service,
      // worth a glance for "chrome" with twenty of them.
      count: dialect.usageKey === 'groupname' && row.value > 1 ? row.value : null,
      cpu: cpuFor.get(row.metric[key]) ?? null,
      memory: memoryFor.get(row.metric[key]) ?? null,
    })),
    sort
  )

  const measured = live.some((s) => s.cpu != null || s.memory != null)

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-title panel-title--services">
          <PulseIcon />
          {/* Named for what is actually in the list. A Linux host with no
              process groups reported falls back to systemd units, and
              calling those "Processes" would be a lie about where they came
              from. */}
          <span>{live.length && dialect.usageTitle ? dialect.usageTitle : 'Services'}</span>
        </div>
        {/* Two different populations, so never one "N of M": `count` is the
            auto-start services that are *expected* up, while `live` is
            everything running, manual and triggered services included - on
            Windows the second is comfortably larger than the first. */}
        <span className="panel-sub">
          {live.length
            ? `${live.length} running`
            : count != null
              ? `${count} ${dialect.servicesLabel}`
              : checking
                ? 'checking…'
                : 'not reporting'}
        </span>
      </div>

      {/* The frame is what the card gives this list; the list scrolls inside
          it. Taking the body out of flow is what lets Specifications decide
          how tall the row is - see .finding-scroll in App.css. */}
      <div className="finding-scroll">
        {error ? (
          <div className="panel-empty panel-error">{error}</div>
        ) : checking ? (
          <Skeleton rows={6} />
        ) : !live.length && !items.length ? (
          <div className="panel-empty reveal">
            {count == null
              ? server.os === 'windows'
                ? 'No service data — is the service collector enabled?'
                : 'No unit data from the agent'
              : server.os === 'linux'
                ? 'No process data — is unidash-agent up to date?'
                : 'Everything that should be running is running'}
          </div>
        ) : (
          <div className="finding-items--detail reveal">
            {/* Anything that should be running and is not comes first: it is the
                only thing here that is a problem rather than a reading. */}
            {/* Folded to one row, the count on its right; opened, every one. */}
            {items.length > 0 && (
              <details className="services-down-detail" onMouseEnter={openOnHover} onMouseLeave={closeOnLeave}>
                <summary className="finding-item">
                  <span className="finding-title">Not running</span>
                  <span className="finding-tag finding-tag--crit">{items.length}</span>
                </summary>
                <ul className="finding-items">
                  {/* By name, with the position as the fallback: a key must
                      never be the shared "unknown unit" placeholder. */}
                  {items.map((metric, i) => (
                    <li className="finding-item" key={`down-${metric.name || metric.display_name || i}`}>
                      <span className="finding-title" title={metric.name || unitName(metric)}>
                        {unitName(metric)}
                      </span>
                      <span className="finding-tag finding-tag--crit">not running</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}

            <ul className="finding-items service-usage">
              {/* Column headings, which stay put while the list scrolls under
                  them - two bare numbers need saying what they are. */}
              {measured && (
                <li className="finding-item service-head">
                  {/* Buttons, not labels: each one sorts the list under it
                      (see SortHeader for how the direction is announced). */}
                  <span className="service-name">
                    <SortHeader label="Name" column="name" sort={sort} onSort={sortBy} start />
                  </span>
                  <span className="service-metric">
                    <SortHeader label="CPU" column="cpu" sort={sort} onSort={sortBy} />
                  </span>
                  <span className="service-metric">
                    <SortHeader label="RAM" column="memory" sort={sort} onSort={sortBy} />
                  </span>
                </li>
              )}
              {live.map((service, i) => (
                <li className="finding-item" key={service.name ?? i}>
                  {/* Name and multiplier travel together: the count belongs to
                      the name, not to the numbers on the right. */}
                  <span className="service-name">
                    <span className="finding-title" title={service.name}>
                      {service.label}
                    </span>
                    {service.count ? <span className="finding-tag">×{service.count}</span> : null}
                    {!measured && service.type ? (
                      <span className="finding-tag">{service.type}</span>
                    ) : null}
                  </span>
                  {/* Both cells always render once anything is measured. A
                      missing figure that simply omitted its cell would slide
                      the other one into the wrong column. */}
                  {measured && (
                    <span
                      className={`service-metric${service.cpu >= 5 ? ' service-metric--busy' : ''}`}
                    >
                      {service.cpu != null ? formatValue(service.cpu, 'percent') : '—'}
                    </span>
                  )}
                  {measured && (
                    <span className="service-metric">
                      {service.memory != null ? formatBytes(service.memory) : '—'}
                    </span>
                  )}
                </li>
              ))}
            </ul>

          </div>
        )}
      </div>

      {/* Outside the scrolling list on purpose: it is a caveat about every row,
          and a reader should not have to scroll past a hundred services to
          find out how to read the two before them. */}
      {!error && measured && dialect.usageKey === 'name' && (
        <p className="finding-note">
          CPU is share of one core. Services sharing one svchost process each show
          that process&rsquo; usage, which the exporter cannot split between them.
        </p>
      )}
      {!error && measured && dialect.usageKey === 'groupname' && (
        <p className="finding-note">
          CPU is share of one core. Processes are grouped by name, so ×n is that
          many processes counted together.
        </p>
      )}
      {!error && !measured && live.length > 0 && (
        <p className="finding-note">Unit state only — per-unit CPU and memory need unidash-agent.</p>
      )}
    </section>
  )
}
