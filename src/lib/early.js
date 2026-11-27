// ---------------------------------------------------------------------------
// Asking before the code that wants the answer has arrived
// ---------------------------------------------------------------------------
// The dashboard is a chunk of its own (Dashboard.jsx), fetched once the
// session says it is wanted. Its panels ask for their data when they first
// render, which is after that chunk has downloaded and run - so the first
// answers used to start a whole chunk-download later than they could have.
// The ones that decide when the page is ready to read are the alert list -
// the largest text on the page when it lands - and the inventory it is
// filtered by; the Servers panel waits for both (OverviewView alertsSettled).
// App.jsx starts those two requests the moment the session answers,
// alongside the chunk, and useActiveAlerts and useServers take the answers
// instead of asking again.
//
// Taken in one of two ways. An answer that is already in when the hook first
// renders is its starting state (takeSettled), so the dashboard's very first
// frame has the alerts in it rather than placeholders for one frame; one
// still in flight is awaited by the hook's first request instead (takeEarly).
//
// Only a first answer, and only a fresh one: an early request is taken once,
// by the first ask for the same thing within FRESH_MS, and after that every
// ask goes to the network as before.
// ---------------------------------------------------------------------------

const FRESH_MS = 5000
const pending = new Map()

/**
 * Start `request()` now, under `key`, unless one is already waiting. The
 * promise is marked handled here; whoever takes it sees the rejection.
 */
export function startEarly(key, request, now = Date.now()) {
  if (pending.has(key)) return
  const entry = { promise: request(), at: now, settled: false, ok: false, value: undefined }
  entry.promise.then(
    (value) => {
      entry.settled = true
      entry.ok = true
      entry.value = value
    },
    () => {
      entry.settled = true
    }
  )
  pending.set(key, entry)
}

const fresh = (entry, now) => now - entry.at < FRESH_MS

/** The early request for `key`, once, if it is fresh; otherwise null. */
export function takeEarly(key, now = Date.now()) {
  const entry = pending.get(key)
  if (!entry) return null
  pending.delete(key)
  return fresh(entry, now) ? entry.promise : null
}

/**
 * The early answer for `key` as `{ value }`, once, if it has already arrived
 * and is fresh; otherwise null - and a request still in flight is left in
 * place for takeEarly.
 */
export function takeSettled(key, now = Date.now()) {
  const entry = pending.get(key)
  if (!entry?.settled) return null
  pending.delete(key)
  return entry.ok && fresh(entry, now) ? { value: entry.value } : null
}

/**
 * Resolves once every early request under `keys` has answered one way or
 * the other, or after `capMs`, whichever is first. Never rejects.
 */
export function earlySettled(keys, capMs) {
  const waits = keys.map((key) => pending.get(key)?.promise.catch(() => {}))
  return Promise.race([Promise.all(waits), new Promise((resolve) => setTimeout(resolve, capMs))])
}
