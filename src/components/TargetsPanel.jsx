import { useMemo } from 'react'
import Skeleton from './Skeleton'
import { useRefresh, useTargets } from '../hooks/usePrometheus'
import { isParked, parkedLast } from '../lib/fleet'
import { formatRelative } from '../lib/format'
import { hostOf, maskPort, portOf } from '../lib/prometheus'
import useAuth from '../hooks/useAuth'
import { TargetIcon } from './Icons'
import BoardPanel from './BoardPanel'
import StateChip from './StateChip'

const EXPORTER_BY_PORT = {
  9100: 'unidash-agent',
  9182: 'unidash-agent',
}

/**
 * One scrape endpoint, as a chip: the port, coloured by whether it answered.
 *
 * On a host with several addresses the address is shown too, since two chips
 * reading ":9182" would not say which network is the one that works.
 */
function EndpointChip({ target, showAddress, unreachable, showPorts }) {
  const instance = target.labels?.instance || ''
  // portOf, not a split on the last colon: an IPv6 instance is `[v6]:port`.
  const port = portOf(instance) || instance
  const address = hostOf(instance)
  const up = target.health === 'up'
  const job = target.labels?.job || ''
  // What answers on this port, for the tooltip - the name a reader knows it
  // by rather than a number.
  // The database exporters (the unidash_db job) by their default ports too; one
  // on another port is named by its job.
  const what =
    EXPORTER_BY_PORT[port] ||
    (job === 'unidash_snmp' ? 'SNMP, through snmp-exporter' : job === 'unidash_db' ? 'database exporter' : job)
  // An address that answers on no port at all, while another address of the
  // same machine does, is a network the machine is not on right now - not a
  // fault. It is shown grey and out of the way rather than red.
  const tone = up ? 'up' : unreachable ? 'away' : 'down'
  // Nothing to label, so no chip. Signed out the API sends no instance and no
  // port, and a chip with neither is a coloured dot in a pill that says which
  // of a machine's endpoints is healthy without saying which endpoint - one
  // per address, so a two-address host got two identical dots. The row's own
  // status dot already carries the health. An empty label is not a smaller
  // version of this control; it is a different control that means nothing.
  if (!instance && !port) return null
  // Without ports the chip is about the ADDRESS, and naming the exporter in
  // the tooltip would put the port back in words - ":9256" and
  // "process-exporter" identify the same service to anyone who would use it.
  const label = showPorts ? (showAddress ? instance : `:${port}`) : address
  const state = up ? 'up' : unreachable ? 'not on this network right now' : `down: ${target.lastError || 'no response'}`
  if (!label) return null
  return (
    <span
      className={`endpoint-chip endpoint-${tone}`}
      title={showPorts ? `${instance} · ${what} · ${state}` : `${address} · ${state}`}
    >
      <span className="endpoint-dot" />
      {label}
    </span>
  )
}

/**
 * One machine and every endpoint Prometheus scrapes on it.
 *
 * Grouped by server rather than listed per endpoint: a Linux host has two
 * exporters (node_exporter on :9100, process-exporter on :9256) and a laptop
 * may have two addresses, and four rows for one machine read as four
 * machines. One row, one dot for the machine as a whole, and a chip per
 * endpoint says which parts of it are answering.
 */
const addressOf = (t) => hostOf(t.labels?.instance)

const RANK = { down: 0, partial: 1, up: 2 }

/**
 * One machine's verdict from its endpoints.
 *
 * An address is reachable if anything on it answers. A machine with several
 * addresses is on one network at a time; the others answering on nothing is
 * expected, and must not flag the machine. So the verdict is drawn from the
 * reachable addresses only: every endpoint on them up is "up", some down is
 * "partial" (an exporter that needs a look), and no address reachable at all
 * is "down". Computed once per machine; the row, the header counts and the
 * sort all read the same answer.
 */
function machineHealth(targets, showPorts) {
  const reachable = new Set(targets.filter((t) => t.health === 'up').map(addressOf))
  const judged = targets.filter((t) => reachable.has(addressOf(t)))
  const state = reachable.size === 0 ? 'down' : judged.every((t) => t.health === 'up') ? 'up' : 'partial'
  return {
    state,
    reachable,
    judgedUp: judged.filter((t) => t.health === 'up').length,
    judged: judged.length,
    addresses: new Set(targets.map(addressOf)).size,
    lastScrape: targets
      .map((t) => (t.lastScrape ? new Date(t.lastScrape).getTime() : 0))
      .reduce((a, b) => Math.max(a, b), 0),
    // The errors are a detail, not a headline: like the fleet cards, the row
    // carries them as a tooltip - hover a row that is down or partial to
    // read which endpoint said what - rather than a red line under every
    // machine that is off the network.
    errors: (state === 'down' ? targets : judged)
      .filter((t) => t.health !== 'up' && t.lastError)
      // The address, not the instance, unless ports are on show: Prometheus
      // writes lastError with the URL it could not reach, so this line is the
      // one place a port would survive every other mask on the page.
      .map((t) => `${showPorts ? t.labels?.instance : addressOf(t)}: ${t.lastError}`),
  }
}

/**
 * The chips to draw for one machine.
 *
 * With ports, one per endpoint: that is the panel's whole question - which
 * exporter on which address answered. Without them, two endpoints on one
 * address are indistinguishable, because the port was the only thing telling
 * them apart; a second identical chip would say nothing and read as a second
 * fault. So they fold to one chip per address, carrying that address's
 * verdict: up if anything on it answered.
 */
function chipsFor(targets, showPorts) {
  if (showPorts) return targets
  const byAddress = new Map()
  for (const t of targets) {
    const seen = byAddress.get(addressOf(t))
    if (!seen || (t.health === 'up' && seen.health !== 'up')) byAddress.set(addressOf(t), t)
  }
  return [...byAddress.values()]
}

/** Is this listed machine parked? Only a row with its inventory row can say. */
const parkedRow = (g) => Boolean(g.server && isParked(g.server))

/**
 * One machine and the endpoints on the one address it is reachable at.
 * `server` is its inventory row, when the grid has one: a parked machine says
 * so beside its name, as its card does, and its row is the card's grey
 * rather than red or green - it is still scraped, and whether it answers is
 * still on the row and in the tooltip, but it is not a fault.
 */
function ServerTargets({ name, server, targets, health, now, showPorts, activeAddress }) {
  const { state, reachable, judgedUp, judged, lastScrape, errors } = health
  const tone = server && isParked(server) ? 'parked' : state
  // One address per machine: the one answering, or the one it last answered
  // at (useFleet works that out). The verdict above is still drawn from
  // every address; only the chips narrow. With no address known yet, all.
  const onActive = activeAddress ? targets.filter((t) => addressOf(t) === activeAddress) : []
  const visible = onActive.length ? onActive : targets
  return (
    <div className={`target-row target-${tone}`} title={errors.length ? errors.join(' · ') : undefined}>
      <span className="target-status-dot" />
      <div className="target-meta">
        <div className="target-name">{name}</div>
        <div className="target-endpoints">
          {chipsFor(visible, showPorts).map((t) => (
            <EndpointChip
              key={t.scrapeUrl || t.labels?.instance}
              target={t}
              // The address is the point of the chip now, so it is always
              // shown - with the port too for a super admin.
              showAddress
              unreachable={reachable.size > 0 && !reachable.has(addressOf(t))}
              showPorts={showPorts}
            />
          ))}
        </div>
      </div>
      <StateChip server={server} />
      <div className="target-right">
        <span className="target-health">{state === 'partial' ? `${judgedUp}/${judged} up` : state}</span>
        {lastScrape ? <span className="target-scraped">{formatRelative((now - lastScrape) / 1000)}</span> : null}
      </div>
    </div>
  )
}

export default function TargetsPanel({ shown = null }) {
  const { data, loading, error } = useTargets()
  // Only a super admin sees exporter ports; everyone else gets one chip per
  // address. This panel reads the targets straight from Prometheus rather
  // than through useFleet, so it does its own masking.
  const { isAdmin: showPorts } = useAuth()
  // Scrape ages are measured against the shared clock, so every row ticks
  // over together instead of on whatever render happens to occur.
  const { at: now } = useRefresh()

  // Fold endpoints into machines, once per fetch rather than per render. The
  // backend stamps every target of a server with its id, across both jobs
  // and every address. Targets without one are not fleet machines -
  // Prometheus scraping itself - and are left out: the admin panel's
  // Monitoring stack tab says whether Prometheus is up (and the stale-data
  // line under the top bar says when it is not), and this list is about the
  // servers.
  const machines = useMemo(() => {
    const groups = new Map()
    for (const t of data) {
      const id = t.labels?.server_id
      if (!id) continue
      if (!groups.has(id)) groups.set(id, {
          id,
          // `instance` only as a fallback for a target with no server_name -
          // masked, because it is host:port.
          name: t.labels.server_name || maskPort(t.labels.instance, showPorts),
          targets: [],
        })
      groups.get(id).targets.push(t)
    }
    const list = [...groups.values()].map((g) => {
      // Endpoints in a stable order within a machine: by address, then port.
      g.targets.sort((a, b) =>
        (a.labels?.instance || '').localeCompare(b.labels?.instance || '', undefined, { numeric: true })
      )
      return { ...g, health: machineHealth(g.targets, showPorts) }
    })
    // Machines with nothing answering first, then partly, then fully up.
    return list.sort((a, b) => RANK[a.health.state] - RANK[b.health.state] || a.name.localeCompare(b.name))
  }, [data, showPorts])

  // Restricted to, and ordered like, what the grid shows - with an inactive
  // machine under every active one even where the grid's groups put it
  // among them. Without a list, every machine in its own worst-first order.
  const listed = useMemo(() => {
    if (!shown) return machines
    const byId = new Map(machines.map((m) => [m.id, m]))
    const rows = shown
      .map((s) => (byId.has(s.id) ? { ...byId.get(s.id), server: s, activeAddress: s.activeAddress || null } : null))
      .filter(Boolean)
    return parkedLast(rows, (m) => m.server)
  }, [machines, shown])

  // The head counts the active machines only: an inactive one that does not
  // answer is listed (last, grey) but is not "down" - fleetSummary's rule.
  const counted = listed.filter((g) => !parkedRow(g))
  const upCount = counted.filter((g) => g.health.state === 'up').length
  const partialCount = counted.filter((g) => g.health.state === 'partial').length
  const downCount = counted.length - upCount - partialCount

  return (
    <BoardPanel className="panel">
      <div className="panel-head">
        <div className="panel-title panel-title--targets">
          <TargetIcon />
          <span>Targets</span>
        </div>
        <div className="panel-stats">
          <span className="target-summary up">{upCount} up</span>
          {partialCount > 0 && <span className="target-summary partial">{partialCount} partial</span>}
          <span className="target-summary down">{downCount} down</span>
        </div>
      </div>
      <div className="target-list">
        {loading && !data.length ? (
          // A line of text is 20px and the list that replaces it is ~157px, so
          // "Loading targets" was itself the layout shift: every panel below
          // this one moved down the moment the answer landed. The skeleton is
          // the shape of the rows that are coming, which is what Skeleton is
          // for - see its own docstring. One row per machine, because that is
          // what this list draws.
          <Skeleton rows={Math.max(shown ? shown.length : 2, 1)} pair={false} />
        ) : error ? (
          <div className="panel-empty panel-error">{error}</div>
        ) : listed.length === 0 ? (
          <div className="panel-empty">No active targets configured</div>
        ) : (
          // Keyed by server id, never by name: two machines can share a name
          // (the same hostname added from two networks before a merge), and
          // the id is what the grouping above is already keyed on.
          listed.map((g) => (
            <ServerTargets
              key={g.id}
              name={g.name}
              server={g.server}
              targets={g.targets}
              health={g.health}
              now={now}
              showPorts={showPorts}
              activeAddress={g.activeAddress}
            />
          ))
        )}
      </div>
    </BoardPanel>
  )
}
