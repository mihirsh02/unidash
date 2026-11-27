// ---------------------------------------------------------------------------
// The fleet: the inventory joined with its live metrics
// ---------------------------------------------------------------------------
// useFleet is the list every card, menu and panel draws from: the
// servers the API knows (useServers), each server's figures for the
// whole fleet in a handful of queries (useFleetMetrics), the scrape
// targets, and for a machine that is down, when it was last seen
// (useLastSeenMany).
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useRef } from 'react'
import { FLEET_UP_JOBS } from '../../config'
import { escapeLabel, escapeRegex, platformOf } from '../../metrics'
import { hostOf, maskPort, normalizeInstant, queryInstant } from '../../lib/prometheus'
import { listServers, pickActiveAddress, targetsOf } from '../../lib/inventory'
import { detectVirtualization } from '../../lib/virtualization'
import { prometheusSilent } from '../../lib/fleet'
import useAuth from '../useAuth'
import { fetchFleetMetrics } from '../../lib/fleetBatch'
import { takeEarly } from '../../lib/early'
import { EMPTY_MAP, NO_ROWS, useFetch } from './fetch'
import { useRefresh, useTargets } from './refresh'

// How far back to look for a host's last successful scrape. Long enough to
// cover a machine that went down over a weekend, short enough that the
// subquery stays cheap - and past it, "last known" is too stale to be worth
// presenting as what the machine is.
const LAST_SEEN_LOOKBACK = '7d'

// How often the last-seen query is re-asked for an unchanged set of hosts.
const LAST_SEEN_RETRY_MS = 5 * 60_000

/**
 * Last successful scrape for a set of servers at once, as
 * { server_id -> unix seconds }: one query captions every unreachable card
 * rather than each card asking on its own.
 *
 * Keyed on the *set* of servers, not the clock. A host's last-seen moment
 * does not move while it stays down, so re-asking every tick would return the
 * same answer for the cost of a 7-day subquery per host; it is asked again
 * when a host joins or leaves the set - which is exactly when the answer can
 * change - and otherwise every few minutes, so one failed query while
 * Prometheus restarts does not leave every down card captioned "no readings"
 * for the rest of the session.
 *
 * By server, not by address: a machine that was last seen at its office
 * address is not "never seen" because it is being asked about at home.
 * The address itself comes back too (`lastAddress`): the one that answered
 * last is the one an unreachable machine's card and target row show.
 */
function useLastSeenMany(serverIds) {
  const { at } = useRefresh()
  const sorted = [...serverIds].sort()
  const key = sorted.length ? sorted.join('|') : null
  // Each id escaped for the regex and then for the string literal it sits in.
  // Ids are hex today, so this changes nothing for them - it is here so an id
  // format with a `.` or a `+` in it can never widen the match or end the
  // literal. The cache key above stays the raw ids.
  const alternation = sorted.map((id) => escapeLabel(escapeRegex(id))).join('|')
  const promql = key
    ? `max by (server_id, instance) (max_over_time(timestamp(up{job=~"${FLEET_UP_JOBS}", server_id=~"${alternation}"} == 1)[${LAST_SEEN_LOOKBACK}:1m]))`
    : null

  const { data, loading, error } = useFetch(
    (signal) =>
      queryInstant(promql, Math.floor(at / 1000), signal).then((raw) => ({
        ids: sorted,
        rows: normalizeInstant(raw),
      })),
    key ? `lastseen|${key}|${Math.floor(at / LAST_SEEN_RETRY_MS)}` : null,
    NO_LAST_SEEN,
    `lastseen|${key}`
  )

  // One row per address now; a server's moment is its latest address's, and
  // that address is the one it was last reachable at.
  const { byServer, lastAddress } = useMemo(() => {
    const when = {}
    const where = {}
    for (const row of data.rows) {
      const id = row.metric.server_id
      if (!(id in when) || row.value > when[id]) {
        when[id] = row.value
        where[id] = hostOf(row.metric.instance || '')
      }
    }
    return { byServer: when, lastAddress: where }
  }, [data])
  // Which servers the answer on hand was asked about. A host that has only
  // just gone down is not in it yet, and until it is, "no readings in the
  // last 7 days" would be a guess - the card shows that it is still asking.
  const answered = useMemo(() => new Set(data.ids), [data])
  return { byServer, lastAddress, answered, loading, error }
}

const NO_LAST_SEEN = { ids: NO_ROWS, rows: NO_ROWS }

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

// How often the inventory is re-read when nobody here has changed it.
// Twenty seconds, not a minute: the API folds a hand-added duplicate row
// back into its machine within a scrape or two of it being added
// (backend/app/reconcile.py), and the page should show one card again about
// as soon as that happens. Five rows of JSON three times a minute is nothing.
const INVENTORY_REFRESH_MS = 20_000

/**
 * The server inventory from the UniDash API.
 *
 * `reloadKey` is bumped by callers after a mutation, for an immediate re-read.
 * It is also re-read on its own every INVENTORY_REFRESH_MS: the inventory no
 * longer changes only when someone edits it here - machines announce their
 * own addresses to the API (backend/app/agent.py), and a laptop that has
 * moved networks should show its new address without a reload. On its own
 * slower clock, not every tick: the inventory changes on the order of
 * minutes, and re-reading it at the refresh interval would be most of the
 * page's requests for an answer that almost never differs.
 */
function useServers(reloadKey = 0) {
  const { at: now } = useRefresh()
  const slot = Math.floor(now / INVENTORY_REFRESH_MS)
  const { data, loading, error, unreachable, at } = useFetch(
    // The reload key rides along with the rows: it says which edits this
    // answer was asked for after, which is how an optimistic edit knows the
    // server has had its say (useInventory, lib/optimistic.js).
    //
    // The first read may already be in flight, asked by App.jsx as the
    // session answered (lib/early.js) - but only for the page's own first
    // read, never for one an edit asked for.
    (signal) =>
      ((reloadKey === 0 && takeEarly('servers')) || listServers(signal)).then((rows) => ({ rows, reloadKey })),
    `servers|${reloadKey}|${slot}`,
    NO_SERVERS,
    // The reload key is part of the question: after an edit the page wants
    // the inventory as it is now, not the answer to a request sent before it.
    `servers|${reloadKey}`,
    reloadKey === 0 ? { key: 'servers', map: (rows) => ({ rows, reloadKey }) } : null
  )
  return { servers: data.rows, answeredFor: data.reloadKey, loading, error, unreachable, at }
}

const NO_SERVERS = { rows: NO_ROWS, reloadKey: -1 }

// ---------------------------------------------------------------------------
// Fleet metrics
// ---------------------------------------------------------------------------

/**
 * Live health for every server at once.
 *
 * One query per role for the WHOLE fleet, not per server: `fleetQuery` unions
 * the OS dialects with `or`, and each returns a series per server. Five
 * requests cover a fleet of any size — per-server queries would be five
 * hundred on a hundred machines. CPU, memory and disk go one step further and
 * read the series Prometheus records for them (lib/fleetBatch.js RECORDED):
 * both dialects under one name, worked out once per evaluation rather than
 * on every tick, and the same numbers the alert rules compare.
 *
 * Everything is folded to one value per `server_id` with max(). For `up` that
 * is what makes a server with several addresses read as up when any one of
 * them answers: its off-network address is always down, and that is not news.
 *
 * Disk is `diskOverall` (recorded as unidash:disk_percent), one value per server - the
 * whole machine's used bytes over its total capacity - so the max() around it
 * only folds duplicate addresses. The per-mountpoint `disk` role still exists
 * and is what the detail panel's "Fullest disk" and the DiskFull alert rules
 * use; a card shows how much storage the machine has left, and the alert is
 * what says *which* volume is the problem.
 */
function useFleetMetrics() {
  const { at } = useRefresh()
  const time = Math.floor(at / 1000)

  // The last answer, so a role that fails on this tick keeps the values it
  // had rather than blanking that figure on every card.
  const previous = useRef(EMPTY_MAP)

  // The queries are lib/fleetBatch.js's; the first answer may already have
  // been asked for by App.jsx (lib/early.js).
  const { data, loading, error, at: answeredAt } = useFetch(
    (signal) => takeEarly('fleet') || fetchFleetMetrics(time, signal, previous.current),
    `fleet|${time}`,
    EMPTY_MAP,
    'fleet',
    { key: 'fleet' }
  )
  useEffect(() => {
    previous.current = data
  }, [data])

  return { metrics: data, loading, error, at: answeredAt }
}

/**
 * Join the inventory with live metrics and scrape health.
 *
 * The inventory is the source of truth for which servers exist — a machine
 * that has never been scraped must still appear, as "unknown", rather than
 * vanishing from the list it was just added to.
 *
 * Joined on `server_id`, the label the backend stamps on every target it
 * writes, because a server may have several targets - one per address - and
 * the metrics come back folded to one row per id. What each joined row then
 * carries:
 *
 *   targets   every address as Prometheus sees it, with its own health, so
 *             the detail page can say which one is answering
 *   instance  the address in use right now - the one that is up, or the
 *             primary when none is - which is what the cards and menus show
 */
export function useFleet(reloadKey) {
  const {
    servers,
    answeredFor,
    loading: invLoading,
    error: invError,
    unreachable: invUnreachable,
    at: invAt,
  } = useServers(reloadKey)
  const { metrics, loading: metricsLoading, error: metricsError, at: metricsAt } = useFleetMetrics()
  const { data: targets, error: targetsError, at: targetsAt } = useTargets()
  // Neither the metrics nor the targets have EVER answered, and both are
  // failing. Every card would otherwise say it is waiting for its first
  // scrape, which sends somebody to look at the exporters when it is
  // Prometheus - or the API in front of it - that is not answering.
  const promSilent = prometheusSilent({ metricsError, metricsAt, targetsError, targetsAt })
  // Exporter ports are a super-admin's business. Masked once here, where every
  // address the dashboard draws is assembled, rather than at each of the eight
  // components that draw one - a component that forgets is a leak, and the
  // scrape join has already happened by this point, so nothing downstream
  // needs the port back.
  const { isAdmin } = useAuth()

  const joined = useMemo(() => {
    const scrape = Object.fromEntries(
      (targets || []).map((t) => [t.labels?.instance, t])
    )
    const byId = new Map(servers.map((s) => [s.id, s]))
    // Guests indexed once, not re-scanned per server: the inner filter made
    // this loop quadratic in the size of the fleet for an answer that is the
    // same grouping every time.
    const guestsByHost = new Map()
    for (const s of servers) {
      if (!s.host_id) continue
      const list = guestsByHost.get(s.host_id)
      if (list) list.push({ id: s.id, name: s.name })
      else guestsByHost.set(s.host_id, [{ id: s.id, name: s.name }])
    }

    return servers.map((server) => {
      const m = metrics[server.id] || {}
      // "Runs on": the host row, if the reference still points at one, and
      // whatever lists this server as its host. Names only - the cards and
      // the detail header show them - and ids to open them.
      const hostRow = server.host_id ? byId.get(server.host_id) : null
      const host = hostRow ? { id: hostRow.id, name: hostRow.name } : null
      const guests = guestsByHost.get(server.id) || NO_ROWS
      const perAddress = targetsOf(server).map((instance) => {
        // `scrape` is keyed on the real instance, so the lookup happens first
        // and the masking after: the port is what matches a row to its target.
        const t = scrape[instance]
        return {
          instance: maskPort(instance, isAdmin),
          // Back to the inventory's own address string - bracket-less for an
          // IPv6 host - so AddressesPanel can match it against server.addresses.
          address: hostOf(instance),
          health: t ? (t.health === 'up' ? 'up' : 'down') : 'unknown',
          lastError: t?.lastError || null,
          lastScrape: t?.lastScrape || null,
        }
      })

      // `up` from a range of sources, most authoritative first. Distinguish
      // "scraped and failing" (down) from "never scraped yet" (unknown) —
      // a server added ten seconds ago is not an outage. Any address
      // answering makes the server up.
      let status = 'unknown'
      if (m.up === 1) status = 'up'
      else if (m.up === 0) status = 'down'
      else if (perAddress.some((a) => a.health === 'up')) status = 'up'
      else if (perAddress.some((a) => a.health === 'down')) status = 'down'

      // The one address this machine is shown at: the one answering, the
      // newest-reported of two that both answer (lib/inventory.js).
      const live = pickActiveAddress(perAddress, server.address_seen) || perAddress[0]
      // The error worth showing for a down host is the primary's; the others
      // are usually "no route" for a network the machine is not on, which
      // says nothing.
      const failing = perAddress.find((a) => a.lastError) || null

      return {
        ...server,
        platform: platformOf(server, m.kernel, m.machine),
        // What the firmware says: names the hypervisor, "VMware" or
        // "Amazon EC2", beside the VM mark.
        virtualization: server.os === 'network' ? null : detectVirtualization(m.machine),
        host,
        guests,
        instance: live.instance,
        // The one address the Servers and Targets panels show: the one that
        // answers, or - for a machine that is down - the one it last
        // answered at (filled in below, once that is known).
        activeAddress: live.address,
        targets: perAddress,
        status,
        cpu: m.cpu ?? null,
        memory: m.memory ?? null,
        disk: m.disk ?? null,
        uptime: m.uptime ?? null,
        // A network device's enabled ports, up and not. A device with ports
        // but none down has no `interfacesDown` series at all, which is 0.
        interfacesUp: m.interfacesUp ?? null,
        interfacesDown: m.interfacesUp != null || m.interfacesDown != null ? (m.interfacesDown ?? 0) : null,
        // Only the kinds this host has a sensor for; an empty object for one
        // that reports none, null for one whose metrics have not arrived.
        temps: m.temps ?? null,
        lastError: status === 'down' ? failing?.lastError || null : null,
        lastScrape: live.lastScrape,
        // Unknown because nothing has been heard from Prometheus at all,
        // rather than because this one target has not been scraped yet.
        promSilent: status === 'unknown' && promSilent,
      }
    })
  }, [servers, metrics, targets, isAdmin, promSilent])

  // When each unreachable host was last actually there. Carried on the server
  // so a card can say "last seen 2h ago" and the detail page can ask its
  // questions at that moment rather than at a `now` the host is absent from.
  const downIds = useMemo(
    () => joined.filter((s) => s.status === 'down').map((s) => s.id),
    [joined]
  )
  const {
    byServer: lastSeen,
    lastAddress,
    answered,
    loading: lastSeenLoading,
    error: lastSeenError,
  } = useLastSeenMany(downIds)

  const fleet = useMemo(
    () =>
      joined.map((server) => {
        if (server.status !== 'down') return { ...server, lastSeen: null, lastSeenPending: false }
        // Still being asked about: neither "last seen" nor "never seen" yet.
        // A failed answer ends the wait - the card then says what it knows.
        const pending = !answered.has(server.id) && !(lastSeenError && !lastSeenLoading)
        // The address it was last reachable at, rather than the first in its
        // list - which may be a network it was never on.
        const last = lastAddress[server.id]
        const was = last ? server.targets.find((a) => a.address === last) : null
        return {
          ...server,
          instance: was ? was.instance : server.instance,
          activeAddress: was ? was.address : server.activeAddress,
          lastSeen: lastSeen[server.id] ?? null,
          lastSeenPending: pending,
        }
      }),
    [joined, lastSeen, lastAddress, answered, lastSeenLoading, lastSeenError]
  )

  return {
    fleet,
    answeredFor,
    loading: invLoading || (metricsLoading && !Object.keys(metrics).length),
    error: invError,
    // The inventory could not be asked at all. The fleet above is the last
    // copy that arrived, and `at` says when that was.
    unreachable: invUnreachable,
    at: invAt,
  }
}
