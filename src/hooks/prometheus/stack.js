// ---------------------------------------------------------------------------
// The monitoring stack's own health
// ---------------------------------------------------------------------------
// Prometheus and Alertmanager as seen by the admin panel's Monitoring stack
// tab: what Prometheus says about itself, the restarts of each service, the
// web front's certificate, and Alertmanager's status.
// ---------------------------------------------------------------------------

import { useMemo } from 'react'
import { FLEET_UP_JOBS } from '../../config'
import { normalizeInstant, queryBatch } from '../../lib/prometheus'
import { fetchAlertmanagerStatus } from '../../lib/alertmanager'
import { watchersOf } from '../../lib/diagnostics'
import { useFetch } from './fetch'
import { useRefresh } from './refresh'

// What Prometheus says about itself, from the self-scrape job. Each is one
// number; they are fetched together and folded into one object.
const STACK_QUERIES = {
  uptime: 'time() - process_start_time_seconds{job="prometheus"}',
  memory: 'process_resident_memory_bytes{job="prometheus"}',
  storage: 'prometheus_tsdb_storage_blocks_bytes',
  series: 'prometheus_tsdb_head_series',
  samplesPerSec: 'rate(prometheus_tsdb_head_samples_appended_total[5m])',
  ruleSeconds: 'max(prometheus_rule_group_last_duration_seconds)',
  reloadOk: 'prometheus_config_last_reload_successful',
  // Machines, not endpoints, judged as the Targets panel judges them: a
  // machine answers if any of its addresses does. max over its `up` series
  // is 1 in exactly that case.
  machinesTotal: `count(max by (server_id) (up{job=~"${FLEET_UP_JOBS}"}))`,
  machinesUp: `count(max by (server_id) (up{job=~"${FLEET_UP_JOBS}"}) == 1)`,
  // How many times each service came back up in the last hour, counted the
  // way UniDashServiceRestarting counts it: drops in uptime, not changes in
  // the start time, which Docker Desktop's clock nudges on its own.
  restartsPrometheus: 'resets((time() - process_start_time_seconds{job="prometheus"})[1h:30s])',
  restartsAlertmanager: 'resets((time() - process_start_time_seconds{job="alertmanager"})[1h:30s])',
  restartsApi: 'resets((time() - process_start_time_seconds{job="unidash_api"})[1h:30s])',
  restartsWeb: 'resets((time() - process_start_time_seconds{job="unidash_web"})[1h:30s])',
  restartsScheduler: 'resets((time() - unidash_backup_scheduler_started_timestamp_seconds)[1h:30s])',
  // The web front, from its status port: when it started, and when the
  // certificate it is actually serving runs out - the mounted one, or the
  // 30-day self-signed fallback web-tls.sh makes when none is mounted.
  webUptime: 'time() - process_start_time_seconds{job="unidash_web"}',
  certExpiry: 'unidash_tls_certificate_expiry_timestamp_seconds',
  certMounted: 'unidash_tls_certificate_expiry_timestamp_seconds{source="mounted"}',
  // What browsers reported (app/api/client_errors.py), over a day: the
  // tab's own list is only the last fifty since the API started.
  clientErrors: 'sum(increase(unidash_client_errors_total[24h]))',
}

// And the ones that answer with a list rather than a number. Asked in the same
// batch; each comes back as its rows.
const STACK_LIST_QUERIES = {
  // The outside watchers (agents/README.md, "The outside check"): when each
  // machine's agent last announced as one, published by the API. The same
  // week-long window OutsideWatcherSilent applies: one silent for longer is
  // taken as retired.
  watchers: 'unidash_outside_watcher_seen_timestamp_seconds > time() - 7 * 86400',
}

const NO_HEALTH = { prometheus: {}, alertmanager: {} }

/**
 * Health of Prometheus and Alertmanager, for the admin panel's Monitoring
 * stack tab: a batch of queries plus an Alertmanager call a tick, asked only
 * while the tab is drawn (StackPanel is its one caller, and unmounts when the
 * tab is left).
 */
export function useStackHealth() {
  const { at } = useRefresh()
  const time = Math.floor(at / 1000)

  const { data, loading } = useFetch(
    async (signal) => {
      const [prom, am] = await Promise.all([
        queryBatch({ ...STACK_QUERIES, ...STACK_LIST_QUERIES }, time, signal).then(({ data }) => ({
          ...Object.fromEntries(
            Object.keys(STACK_QUERIES).map((key) => {
              const rows = normalizeInstant(data[key])
              return [key, rows.length ? rows[0].value : null]
            })
          ),
          watchers: watchersOf(normalizeInstant(data.watchers)),
        })),
        fetchAlertmanagerStatus(signal).then(
          (s) => ({
            up: true,
            version: s?.versionInfo?.version || null,
            // Alertmanager reports its start time, not a duration.
            uptime: s?.uptime ? Math.max(0, time - new Date(s.uptime).getTime() / 1000) : null,
            cluster: s?.cluster?.status || null,
          }),
          () => ({ up: false })
        ),
      ])
      return {
        prometheus: {
          ...prom,
          reloadOk: prom.reloadOk == null ? null : prom.reloadOk === 1,
          // A count() over nothing is an empty vector, not zero.
          machinesUp: prom.machinesTotal != null ? prom.machinesUp ?? 0 : null,
        },
        alertmanager: am,
      }
    },
    `stack|${time}`,
    NO_HEALTH,
    'stack'
  )

  return useMemo(() => ({ ...data, loading }), [data, loading])
}
