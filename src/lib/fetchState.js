// ---------------------------------------------------------------------------
// What a fetch hook keeps when an answer arrives, and when one does not.
// ---------------------------------------------------------------------------
// Pulled out of useFetch so the rules can be tested without React.
//
// The rule that matters: a failed request never throws away what the page
// already has. It used to replace the data with the hook's empty starting
// value, so one /api/servers that timed out emptied the fleet - "No servers
// yet", the alerts panel unmounted, an open detail page closed and whatever
// was being typed into it lost - and all of it came back on the next tick.
// Now the last good answer stays on screen, the error is carried beside it,
// and `at` goes on saying when that answer was taken, which is what the
// "Showing data from ..." banner reads.
// ---------------------------------------------------------------------------

/** Before anything has answered. `at` is null until a request succeeds. */
export const initialFetchState = (initial) => ({
  data: initial,
  error: null,
  unreachable: false,
  at: null,
  key: null,
})

/**
 * Does this error mean "nothing answered" rather than "it answered no"?
 *
 * The clients in lib/ say "Cannot reach ..." when fetch itself failed, and a
 * gateway status (502-504) is nginx saying the same about the service behind
 * it. A 401, a 403 or a bad query is an answer - the service is up - and is
 * not what the stale-data banner is for.
 */
export function isUnreachable(err) {
  const status = err?.status
  if (status == null) return /cannot reach/i.test(String(err?.message || ''))
  return status >= 502 && status <= 504
}

/**
 * The state after one request settles.
 *
 * @param prev     the state before
 * @param key      the key this answer is now filed under
 * @param outcome  `{ data }` for a success, `{ error }` for a failure
 * @param now      the clock, passed in so tests need not stub Date
 */
export function settleFetch(prev, key, outcome, now = Date.now()) {
  if ('error' in outcome) {
    const err = outcome.error
    return {
      ...prev,
      // Kept: the last good answer is still the best thing to show.
      data: prev.data,
      at: prev.at,
      error: err?.message || String(err),
      unreachable: isUnreachable(err),
      key,
    }
  }
  return { data: outcome.data, error: null, unreachable: false, at: now, key }
}

/**
 * Should a new key start a request, or wait for the one already running?
 *
 * `identity` is the key without the clock in it: the question being asked,
 * not the moment it is asked for. A request still running for the same
 * question is left alone when the clock ticks - at a 5-second refresh a batch
 * that takes six used to be aborted every tick and never land at all. A
 * different question (another server, another expression, a reload after an
 * edit) replaces it.
 *
 * @returns 'start' | 'wait'
 */
export function nextRequest(inflight, identity) {
  return inflight && inflight.identity === identity ? 'wait' : 'start'
}

/**
 * The one line under the header while the page is showing old data, or null
 * while everything is answering.
 *
 * Only one source is named. Every Prometheus request goes through the API, so
 * an API that is down takes Prometheus with it, and "the API and Prometheus
 * are not answering" would send somebody to check a service that is fine.
 *
 * @param api   `{ down, at }` for the UniDash API
 * @param prom  `{ down, at }` for Prometheus
 * @param timeOf  formats a timestamp; passed in so tests do not depend on
 *                the machine's locale
 */
export function staleMessage(api, prom, timeOf = (ms) => new Date(ms).toLocaleTimeString()) {
  const who = api?.down ? 'the API' : prom?.down ? 'Prometheus' : null
  if (!who) return null
  // The older of the two copies on screen, if both are old.
  const times = [api?.down && api.at, prom?.down && prom.at].filter((t) => Number.isFinite(t))
  const since = times.length ? Math.min(...times) : null
  return since != null
    ? `Showing data from ${timeOf(since)} — ${who} is not answering. Retrying.`
    : `${who === 'the API' ? 'The API' : who} is not answering. Retrying.`
}
