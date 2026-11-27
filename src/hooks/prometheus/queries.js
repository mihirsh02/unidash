// ---------------------------------------------------------------------------
// Instant and range queries, batched
// ---------------------------------------------------------------------------
// What a panel asks Prometheus through: several instant queries as one
// request (useQueryMany), a page of charts over one window as one request
// (useQueryRangeMany), and the explorer's one-shot query (useAdHocQuery).
// ---------------------------------------------------------------------------

import { useCallback, useMemo } from 'react'
import { CHART_POINTS } from '../../config'
import {
  normalizeInstant,
  normalizeRange,
  queryBatch,
  queryInstant,
  queryRange,
  queryRangeBatch,
} from '../../lib/prometheus'
import { EMPTY_MAP, NO_ROWS, useFetch } from './fetch'
import { useRefresh } from './refresh'

/**
 * The [start, end] window for a range query, in unix seconds, aligned to the
 * shared clock. `step` is chosen so Prometheus returns about CHART_POINTS
 * samples regardless of how wide the range is. Only useQueryRangeMany needs
 * it, so it stays module-private.
 */
function useTimeWindow(rangeMinutes, at, points = CHART_POINTS) {
  return useMemo(() => {
    const end = Math.floor(at / 1000)
    const start = end - rangeMinutes * 60
    const step = Math.max(1, Math.round((end - start) / points))
    return { start, end, step }
  }, [rangeMinutes, at, points])
}

const EMPTY_MANY = { rows: EMPTY_MAP, errors: EMPTY_MAP }

/**
 * Several instant queries as one request from the page's point of view.
 *
 * A panel that reads five metrics used to be five hooks, five fetches and five
 * renders a tick. This runs them together and settles once: `data` maps each
 * key to that query's rows (an empty array until it lands; a key whose query
 * is null is skipped). The batch re-issues only when the clock or a query
 * changes.
 *
 * `atSeconds` evaluates the expressions at a past instant instead of now. They
 * are untouched - Prometheus is simply asked what it would have answered then
 * - which is what lets a panel show a host's last known state without a
 * second set of queries written for the purpose. A fixed timestamp also takes
 * the batch off the refresh clock: history does not change, so it runs once
 * and never again for that instant.
 *
 * `everyMs` slows the clock for the batch: facts that change only when
 * hardware does - core counts, memory size, the CPU model - need not be asked
 * every 15 seconds.
 *
 * The result also carries `rows(key)`: one query's slice as `{ data, loading,
 * error }`, with `data` an empty array until it lands, so the panels that
 * share this hook do not each restate the adapter.
 */
export function useQueryMany(queries, atSeconds = null, everyMs = null) {
  const { at } = useRefresh()
  const clock = everyMs ? Math.floor(at / everyMs) * everyMs : at
  const time = atSeconds ?? Math.floor(clock / 1000)
  const entries = Object.entries(queries).filter(([, q]) => q)
  const asked = entries.map(([k, q]) => `${k}=${q}`).join('|')
  const key = entries.length ? `many|${time}|${asked}` : null

  const result = useFetch(
    async (signal) => {
      // A member that failed keeps its own empty slice and its own error; the
      // members that answered are still returned. Throwing on the first error
      // used to blank every fact on the Specifications panel whenever one
      // join met a transient duplicate series - the five minutes after a
      // Prometheus restart with changed target labels - which is exactly when
      // the other sixteen were wanted.
      const { data, errors } = await queryBatch(Object.fromEntries(entries), time, signal)
      return {
        rows: Object.fromEntries(entries.map(([k]) => [k, normalizeInstant(data[k])])),
        errors,
      }
    },
    key,
    EMPTY_MANY,
    `many|${atSeconds ?? 'now'}|${asked}`
  )

  // The batch failing as a whole (the API unreachable) is every row's error;
  // one member failing is that member's alone. `answered` as in
  // useQueryRangeMany below: `loading` is true again on every tick, and a
  // count that is 0 has to be told from one not yet asked.
  const { data: many, loading, error: fetchError } = result
  const answered = result.at != null
  const rows = useCallback(
    (k) => ({ data: many.rows[k] || NO_ROWS, loading, answered, error: fetchError || many.errors[k] || null }),
    [many, loading, answered, fetchError]
  )
  return { data: many.rows, loading, answered, error: fetchError || Object.values(many.errors)[0] || null, rows }
}

/**
 * Time series for a page of charts that share a window, as one request.
 *
 * The server page draws a dozen charts over the same range, and each used to
 * be its own request every tick. They are one batch now (queryRangeBatch),
 * keyed and settled like useQueryMany, with the window computed once so every
 * chart on the page ends at the same instant. A query that is null is left
 * out.
 *
 * `endSeconds` pins the right edge of the window to a past instant instead of
 * the shared clock - the range version of useQueryMany's `atSeconds`, and
 * what lets a chart show the hours *before* a host went dark rather than the
 * flat nothing since.
 *
 * `rows(key)` hands one chart its slice as `{ data, loading, error, window }`.
 * `window` is the range asked for, in unix seconds, so a chart can draw the
 * whole of it rather than just the stretch that has samples - and knows the
 * step, which is what tells a gap in the data from the spacing of the samples.
 *
 * `points` is how many samples the range is cut into - a chart's CHART_POINTS
 * unless the caller needs a finer step (the alert history does).
 */
export function useQueryRangeMany(queries, rangeMinutes, endSeconds = null, points = CHART_POINTS) {
  const { at } = useRefresh()
  const requested = useTimeWindow(rangeMinutes, endSeconds != null ? endSeconds * 1000 : at, points)
  const { start, end, step } = requested
  const entries = Object.entries(queries).filter(([, q]) => q)
  const asked = entries.map(([k, q]) => `${k}=${q}`).join('|')

  const result = useFetch(
    async (signal) => {
      const ranges = Object.fromEntries(entries.map(([k, query]) => [k, { query, start, end, step }]))
      const { data, errors } = await queryRangeBatch(ranges, signal)
      return {
        rows: Object.fromEntries(entries.map(([k]) => [k, normalizeRange(data[k])])),
        errors,
      }
    },
    entries.length ? `rangemany|${start}|${end}|${step}|${asked}` : null,
    EMPTY_MANY,
    `rangemany|${endSeconds ?? 'now'}|${rangeMinutes}|${asked}`
  )

  const { data: many, loading, error: fetchError } = result
  // Whether any answer has landed yet. Every refresh moves the window, so
  // `loading` is true on every tick, not only the first; a chart that hides
  // itself when empty needs this to tell "not answered yet" from "answered
  // empty, and asking again".
  const answered = result.at != null
  const rows = useCallback(
    (k) => ({
      data: many.rows[k] || NO_ROWS,
      loading,
      answered,
      error: fetchError || many.errors[k] || null,
      window: requested,
    }),
    [many, loading, answered, fetchError, requested]
  )
  return { loading, error: fetchError, window: requested, rows }
}

const EMPTY_RESULT = { series: [], rows: null }

/**
 * One-shot query for the PromQL explorer.
 *
 * Deliberately NOT keyed on the shared clock — an expression someone is still
 * editing should not be re-issued every few seconds. It re-runs when the mode
 * or range changes, or when `nonce` is bumped by the Run button.
 */
export function useAdHocQuery(promql, mode, rangeMinutes, nonce) {
  const run = (signal) => {
    if (!promql.trim()) return Promise.resolve(EMPTY_RESULT)

    // Sent because somebody pressed Run, so not marked as background: see
    // lib/background.js.
    if (mode === 'table') {
      return queryInstant(promql, null, signal, { background: false }).then((raw) => ({
        series: [],
        rows: normalizeInstant(raw),
      }))
    }

    const end = Math.floor(Date.now() / 1000)
    const start = end - rangeMinutes * 60
    const step = Math.max(1, Math.round((end - start) / CHART_POINTS))
    return queryRange(promql, { start, end, step }, signal, { background: false }).then((raw) => ({
      series: normalizeRange(raw),
      rows: null,
      window: { start, end, step },
    }))
  }

  return useFetch(run, `adhoc|${mode}|${rangeMinutes}|${nonce}|${promql}`, EMPTY_RESULT)
}
