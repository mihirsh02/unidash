// ---------------------------------------------------------------------------
// Client for the UniDash inventory API (backend/app/main.py)
// ---------------------------------------------------------------------------
// This is the only writable surface in the app. Everything else reads from
// Prometheus.
//
// Writes can come back 401 when the backend has users configured and nobody is
// signed in. The status is carried on the error so the UI can offer a sign-in
// rather than showing a dead end — see useAuth and LoginDialog.
// ---------------------------------------------------------------------------

// With their extensions, so the module also loads under plain Node for tests/.
import { API_PATH } from '../config.js'
import { withPort } from './prometheus.js'
import { reportUnauthorized } from './unauthorized.js'
import { withBackground } from './background.js'
import { NOTE_MAX, TTL_DEFAULT, clampTtl } from './enrolment.js'
import { JSON_HEADERS, jsonOrNull, send } from './http.js'

export class InventoryError extends Error {
  constructor(message, { status = null } = {}) {
    super(message)
    this.name = 'InventoryError'
    this.status = status
  }
}

// `background` marks a read the page makes on its own clock (lib/background.js).
// Writes never pass it: a write is somebody using the page, and that is what a
// session is meant to be renewed by.
export async function request(path, { background = false, ...options } = {}) {
  const response = await send(
    `${API_PATH}${path}`,
    {
      // The session cookie, on a same-origin request - see lib/auth.js for
      // why that is enough and what a cross-origin deployment would need.
      credentials: 'same-origin',
      headers: withBackground(JSON_HEADERS, background),
      ...options,
    },
    () => new InventoryError('Cannot reach the UniDash API')
  )
  if (response.status === 204) return null
  const body = await jsonOrNull(response)
  if (!response.ok) {
    if (response.status === 401) reportUnauthorized()
    throw new InventoryError(detailOf(body) || `HTTP ${response.status}`, {
      status: response.status,
    })
  }
  return body
}

/**
 * FastAPI reports validation failures as a list of per-field objects; a plain
 * String() on that yields "[object Object]", so unpack it into something a
 * person can act on.
 */
function detailOf(body) {
  const detail = body?.detail
  if (!detail) return null
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail
      .map((d) => {
        const field = Array.isArray(d.loc) ? d.loc[d.loc.length - 1] : null
        return field ? `${field}: ${d.msg}` : d.msg
      })
      .join('; ')
  }
  return null
}

// Re-read every 20 seconds by useServers, and after every edit.
export const listServers = (signal) => request('/servers', { signal, background: true })

export const createServer = (server) =>
  request('/servers', { method: 'POST', body: JSON.stringify(server) })

const updateServer = (id, changes) =>
  request(`/servers/${id}`, { method: 'PATCH', body: JSON.stringify(changes) })

export const deleteServer = (id) => request(`/servers/${id}`, { method: 'DELETE' })

/**
 * Move a server through its lifecycle: 'active' | 'inactive'.
 *
 * A thin wrapper over the same PATCH, named for what it means rather than what
 * it sends — the call sites read as intent ("mark this inactive") instead of
 * as a field assignment.
 *
 *   active    scraped, alerts normally
 *   inactive  still scraped, but raises no alerts at all
 */
export const setServerState = (id, state) => updateServer(id, { state })

/**
 * Replace a server's address list. Order matters: the first is the primary,
 * shown when the machine answers at none of them.
 */
export const setServerAddresses = (id, addresses) => updateServer(id, { addresses })

/**
 * Replace a server's database list (backend models.DatabaseEntry): each
 * `{ engine, port, name }`, [] for none. The whole list, like addresses -
 * the API has no per-entry route. A port left null takes the engine's
 * exporter default or, sent by anyone but an admin, keeps the one the entry
 * already had (they are never shown it).
 */
export const setServerDatabases = (id, databases) =>
  updateServer(id, {
    databases: databases.map(({ engine, port, name }) => ({ engine, port: port ?? null, name: name || null })),
  })

/**
 * Fold another inventory row into this one: one machine that was added twice,
 * once per network it lives on. The source row is deleted and its addresses
 * join this server's. Series Prometheus already stored under the source's id
 * stay there - it does not rewrite history - so this server's charts start at
 * the merge for the absorbed address.
 */
export const mergeServers = (id, sourceId) =>
  request(`/servers/${id}/merge`, { method: 'POST', body: JSON.stringify({ source: sourceId }) })

/**
 * Let this machine's agent be issued a new key (backend agentkeys.py) - after
 * a reinstall lost the old one, its announcements are refused until this.
 * Admin only on the server.
 */
export const resetAgentKey = (id) => request(`/servers/${id}/agent-key/reset`, { method: 'POST' })

/**
 * Ask this machine's agent to update itself to the version the API ships
 * (`true`), or withdraw the request (`false`). The agent picks it up on its
 * next announcement, within about five minutes, if its host allows it.
 */
export const setAgentUpdate = (id, requested) => updateServer(id, { agent_update_requested: Boolean(requested) })

/**
 * The agent version the API ships per OS: `{ windows, linux }`. Read on the
 * page's own schedule, so marked background.
 */
export const fetchAgentVersions = (signal) => request('/agent/version', { signal, background: true })

// ---------------------------------------------------------------------------
// Agent enrolment codes (lib/enrolment.js for the vocabulary)
// ---------------------------------------------------------------------------
// Admin only on the server. The code's value is in the create response and
// nowhere else - the list gives each code's state, never the code - so the
// dialog that asked for one is the only place it can ever be shown.

// Re-read on the dialog's own clock while it is open, so marked background.
export const listEnrolmentCodes = (signal) =>
  request('/agent/enrolment-codes', { signal, background: true })

/** Resolves to `{ id, code, note, created_at, expires_at }`. */
export const createEnrolmentCode = ({ ttlMinutes = TTL_DEFAULT, note = '' } = {}) =>
  request('/agent/enrolment-codes', {
    method: 'POST',
    body: JSON.stringify({ ttl_minutes: clampTtl(ttlMinutes), note: String(note).trim().slice(0, NOTE_MAX) }),
  })

export const revokeEnrolmentCode = (id) =>
  request(`/agent/enrolment-codes/${encodeURIComponent(id)}`, { method: 'DELETE' })

/**
 * Sweep an address range for machines already running an exporter. A CIDR,
 * a dashed range or one address; up to a /22. Needs the write permission,
 * like adding a server, because it is the step before adding one.
 */
export const scanNetwork = (range, ports, signal) =>
  request('/scan', { method: 'POST', body: JSON.stringify({ range, ...(ports ? { ports } : {}) }), signal })

/**
 * Every `host:port` Prometheus scrapes for a server - one per scraped
 * address, each its own `instance` label, written the way Prometheus writes
 * it (an IPv6 address in brackets) so it matches the label byte for byte.
 * Not a join key: the join key is `server_id`, which all of them carry.
 *
 * The API's `dormant_addresses` - announced once, not named in the machine's
 * latest announcement - are on the row but not in Prometheus, so they are
 * left out here too; AddressesPanel still lists them.
 */
export const targetsOf = (server) => {
  const all = server.addresses?.length ? server.addresses : [server.address]
  const dormant = new Set(server.dormant_addresses || [])
  const scraped = all.filter((a) => !dormant.has(a))
  return (scraped.length ? scraped : all).map((a) => withPort(a, server.port))
}

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------
// A domain is an operator's grouping — "production", "Bangalore DC" — that no
// exporter can report, so it is stored alongside the inventory and attached to
// servers by hand. See backend/app/domains.py for why they are records rather
// than a free-text field.

// Read when the page loads and after an edit to the domains - the edit itself
// already renewed the session, so this read need not.
export const fetchDomains = (signal) => request('/domains', { signal, background: true })

export const createDomain = (payload) =>
  request('/domains', { method: 'POST', body: JSON.stringify(payload) })

export const updateDomain = (id, patch) =>
  request(`/domains/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })

/**
 * Delete a domain. Its servers are unassigned rather than deleted; the
 * response says how many, so the UI can report it.
 */
export const deleteDomain = (id) => request(`/domains/${id}`, { method: 'DELETE' })

/**
 * Rename a server. The name is a label for people: metrics stay attached to
 * `server_id`, so history and alerts follow the machine across a rename. What
 * the machine calls *itself* is never changed by this - that is its hostname,
 * which it keeps reporting, and which the detail page offers as a way back.
 */
export const setServerName = (id, name) => updateServer(id, { name })

/** Assign or clear a server's domain. `''` clears it. */
export const setServerDomain = (id, domain) => updateServer(id, { domain: domain || '' })

/** Say which server this one runs inside (a WSL guest's Windows host). `''` clears it. */
export const setServerHost = (id, hostId) => updateServer(id, { host_id: hostId || '' })

/** Say what a server is for; its role picks the lines it is judged by (lib/thresholds.js). */
export const setServerRole = (id, role) => updateServer(id, { role: role || 'general' })

/** What a network device is: one of lib/deviceTypes.js's keys. */
export const setServerDeviceType = (id, deviceType) => updateServer(id, { device_type: deviceType })

/**
 * A server's own alert lines, `{ cpu, memory, disk }` each `{ warn, crit }`
 * or null - or null for none of its own, back to its role's. `''` clears.
 */
export const setServerThresholds = (id, thresholds) => updateServer(id, { thresholds: thresholds || '' })

/** Addresses one machine may hold (backend models.MAX_ADDRESSES). */
export const MAX_ADDRESSES = 2

/**
 * The one address to show for a machine, from its per-address scrape state
 * (`{ address, health, ... }`, in the inventory's order) and when the machine
 * last reported each address (`server.address_seen`, ISO times).
 *
 * The one answering. If both answer, the one the machine reported most
 * recently - the network it is on now - rather than whichever Prometheus
 * scraped last, which alternates every few seconds between two healthy
 * addresses and would make the card flicker. If neither answers, the one
 * reported most recently here too; useFleet then prefers the one it last
 * answered at, once that is known. Ties (nothing reported, or reported
 * together) keep the inventory's order, primary first.
 */
export function pickActiveAddress(perAddress, seen = {}) {
  if (!perAddress?.length) return null
  const up = perAddress.filter((a) => a.health === 'up')
  const pool = up.length ? up : perAddress
  const at = (a) => {
    const t = seen?.[a.address]
    const ms = t ? Date.parse(t) : NaN
    return Number.isFinite(ms) ? ms : -Infinity
  }
  let best = pool[0]
  for (const a of pool) if (at(a) > at(best)) best = a
  return best
}
