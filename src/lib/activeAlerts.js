// ---------------------------------------------------------------------------
// The active-alerts request, on its own
// ---------------------------------------------------------------------------
// What useActiveAlerts (hooks/usePrometheus.js) asks on every tick. Out here,
// rather than inline in the hook, so App.jsx can ask it early (lib/early.js)
// without pulling the data hooks - and the dashboard chunk with them - into
// the entry script. The hook's comment says why it is these two sources.
// ---------------------------------------------------------------------------

import { fetchRuleAlerts, normalizeRuleAlert } from './prometheus.js'
import { fetchAlerts, isPipelineHeartbeat, withAlertmanagerState } from './alertmanager.js'

export function fetchActiveAlerts(signal) {
  return Promise.all([
    fetchRuleAlerts(signal),
    fetchAlerts(signal).catch((err) => {
      if (err?.name === 'AbortError') throw err
      return null
    }),
  ]).then(([rules, held]) => ({
    alerts: withAlertmanagerState(
      rules.filter((a) => !isPipelineHeartbeat(a)).map(normalizeRuleAlert),
      held && held.filter((a) => !isPipelineHeartbeat(a))
    ),
    alertmanagerDown: held === null,
  }))
}
