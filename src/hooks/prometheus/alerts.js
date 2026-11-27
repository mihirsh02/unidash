// ---------------------------------------------------------------------------
// Active alerts
// ---------------------------------------------------------------------------
// What the rules currently hold, from Prometheus, with Alertmanager's
// silences and inhibitions layered on.
// ---------------------------------------------------------------------------

import { useMemo } from 'react'
import { compareAlerts } from '../../lib/alertmanager'
import { fetchActiveAlerts } from '../../lib/activeAlerts'
import { takeEarly } from '../../lib/early'
import { NO_ROWS, useFetch } from './fetch'
import { useRefresh } from './refresh'

const NO_ALERTS = { alerts: NO_ROWS, alertmanagerDown: false }

/**
 * What the rules currently hold: firing and pending, from Prometheus itself.
 *
 * Prometheus is the source because it is the earliest honest one - its list
 * includes an alert from the moment the condition is first true, marked
 * pending until the rule's `for:` has elapsed, and it is there whether or not
 * Alertmanager is running. Alertmanager is asked on the same tick for the
 * one thing only it knows, silences and inhibitions, and its answer is
 * layered on; if it is not answering the list is shown as Prometheus has it.
 *
 * `error` is therefore about Prometheus. `unreachable` says Alertmanager is
 * down - nothing is being delivered - which the bell reports as its own row
 * and the panel notes in its heading, without hiding a single alert.
 */
export function useActiveAlerts() {
  const { tick } = useRefresh()
  const { data, loading, error, at } = useFetch(
    // The first ask may already have been made, by App.jsx as the session
    // answered (lib/early.js); every one after goes to the network.
    (signal) => takeEarly('alerts') || fetchActiveAlerts(signal),
    `alerts|${tick}`,
    NO_ALERTS,
    'alerts',
    { key: 'alerts' }
  )

  // Sorted once per response, not per render: a fresh array every render
  // would defeat every consumer's memo.
  const alerts = useMemo(() => [...data.alerts].sort(compareAlerts), [data])
  return {
    alerts,
    loading,
    error,
    unreachable: data.alertmanagerDown,
    // When the list on hand arrived; null until the first one has.
    at,
  }
}
