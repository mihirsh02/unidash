import useAuth from '../hooks/useAuth'
import { useConnection, useRefresh, useStackHealth } from '../hooks/usePrometheus'
import { METRICS_PATH } from '../lib/diagnostics'
import { useApiDiagnostics, useConfigProblems } from '../hooks/useStackDiagnostics'
import { StackViewPicker } from './StackViews'
import useStoredState from '../hooks/useStoredState'
import { DEFAULT_STACK_VIEW, isStackView } from '../lib/views'
import { formatBytes, formatDuration } from '../lib/format'
import { compact, restarts, shown } from './stackPanel/format'
import { Row, Service } from './stackPanel/Service'
import ApiPerformance from './stackPanel/ApiPerformance'
import Backups from './stackPanel/Backups'
import BrowserErrors from './stackPanel/BrowserErrors'
import ConfigProblems from './stackPanel/ConfigProblems'
import DatabaseService from './stackPanel/DatabaseService'
import OutsideCheck from './stackPanel/OutsideCheck'
import WebFront from './stackPanel/WebFront'

// The blocks, their row helpers and their polling hooks are in stackPanel/ and
// hooks/useStackDiagnostics.js; this module lays them out.

/**
 * The health of the monitoring stack itself: the admin panel's "Monitoring
 * stack" tab (AdminPage.jsx). It was a popover behind the "connected" badge
 * in the top bar; the badge is gone and this is its only home.
 *
 * Drawn from the self-scrape Prometheus keeps of its own metrics, from
 * Alertmanager's status endpoint and from the API's own diagnostics. Nothing
 * about the fleet: that is what the rest of the dashboard is for. Every
 * endpoint behind it is Super Admin only on the server as well.
 *
 * @param fleetSize  how many machines the inventory holds (archive and trash
 *                   excluded). Taken from the inventory rather than from
 *                   Prometheus so the total moves the moment a server is
 *                   added; Prometheus only learns of a new machine after its
 *                   first scrape, up to 25 seconds later, and until then the
 *                   new one simply counts as not answering.
 * @param problems   the configuration problems the Dashboard already asks
 *                   for (useConfigProblems), so the page asks once. Without
 *                   it the panel asks for itself - still only a Super
 *                   Admin's panel does.
 */
export default function StackPanel({ fleetSize = null, problems: handed = null }) {
  const { status, version, error } = useConnection()
  const { isAdmin } = useAuth()
  const health = useStackHealth()
  const api = useApiDiagnostics()
  const own = useConfigProblems(isAdmin && handed == null)
  const problems = handed ?? own
  // The layout (Compact / Grid / Table), read by fleet.css and remembered
  // per browser.
  const [stackView, setStackView] = useStoredState('stackview', DEFAULT_STACK_VIEW, isStackView)
  const errors = problems.filter((p) => p.level === 'error').length

  const p = health.prometheus
  const am = health.alertmanager
  const proc = api.health?.process
  const sys = api.health?.system
  const backups = api.backups
  // The page's clock, not Date.now(): a render must not read the wall clock
  // (it would differ between renders for no change of input).
  const now = Math.floor(useRefresh().at / 1000)
  const promUp = status === 'connected'

  return (
    <section className="admin-section" aria-labelledby="admin-stack">
      <h2 id="admin-stack" className="admin-heading">
        Monitoring stack
      </h2>
      <div className="stack-board" data-ud-stack-view={stackView}>
        <div className="stack-title">
          What each part reports about itself
          <StackViewPicker view={stackView} onChange={setStackView} />
        </div>

        {problems.length > 0 && <ConfigProblems problems={problems} errors={errors} />}

        <Service
          name="Prometheus"
          up={promUp}
          version={version}
          note={error || 'Not answering. Nothing on this page is current until it is back.'}
        >
          <Row label="Uptime" value={shown(p.uptime, formatDuration)} />
          <Row label="Memory" value={shown(p.memory, formatBytes)} />
          <Row label="On disk" value={shown(p.storage, formatBytes)} />
          <Row label="Active series" value={compact(p.series)} />
          <Row label="Samples ingested" value={shown(p.samplesPerSec, (v) => `${compact(v)}/s`)} />
          <Row
            label="Rule evaluation"
            value={shown(p.ruleSeconds, (v) => `${(v * 1000).toFixed(0)} ms`)}
            tone={p.ruleSeconds != null && p.ruleSeconds > 5 ? 'warn' : null}
          />
          <Row
            label="Last config reload"
            value={p.reloadOk == null ? '—' : p.reloadOk ? 'succeeded' : 'FAILED'}
            tone={p.reloadOk == null ? null : p.reloadOk ? 'ok' : 'crit'}
          />
          <Row label="Restarts (1h)" {...restarts(p.restartsPrometheus)} />
          <Row
            label="Fleet machines"
            value={
              fleetSize != null
                ? `${Math.min(p.machinesUp ?? 0, fleetSize)} of ${fleetSize} answering`
                : p.machinesTotal != null
                  ? `${p.machinesUp} of ${p.machinesTotal} answering`
                  : '—'
            }
            tone={
              fleetSize != null
                ? (p.machinesUp ?? 0) < fleetSize ? 'warn' : null
                : p.machinesTotal != null && p.machinesUp < p.machinesTotal ? 'warn' : null
            }
          />
        </Service>

        <Service
          name="Alertmanager"
          up={Boolean(am.up)}
          version={am.version}
          note="Not running. Rules still evaluate and the Active alerts panel still works; nothing is delivered to mail or chat."
        >
          <Row label="Uptime" value={shown(am.uptime, formatDuration)} />
          <Row label="Cluster" value={am.cluster || '—'} tone={am.cluster === 'ready' ? 'ok' : null} />
          <Row label="Restarts (1h)" {...restarts(p.restartsAlertmanager)} />
        </Service>

        <WebFront p={p} now={now} />

        {/* UniDash watching itself. Everything above is about the tools it
            reads; this is the service that serves this page. */}
        <Service
          name="UniDash API"
          up={Boolean(api.health)}
          version={api.health?.version}
          note={api.error || 'Not answering.'}
        >
          <Row label="Uptime" value={shown(proc?.uptime_seconds, formatDuration)} />
          <Row label="Memory" value={shown(proc?.resident_bytes, formatBytes)} />
          <Row label="CPU" value={shown(proc?.cpu_percent, (v) => `${v.toFixed(1)}%`)} />
          <Row label="Threads" value={compact(proc?.threads)} />
          <Row
            label="Database"
            value={
              api.health?.database
                ? api.health.database.reachable
                  ? `${api.health.database.latency_ms} ms`
                  : 'unreachable'
                : '—'
            }
            tone={
              api.health?.database
                ? !api.health.database.reachable
                  ? 'crit'
                  : api.health.database.latency_ms > 50
                    ? 'warn'
                    : 'ok'
                : null
            }
          />
          <Row
            label="Targets writable"
            value={api.health ? (api.health.targets_writable ? 'yes' : 'NO') : '—'}
            tone={api.health && !api.health.targets_writable ? 'crit' : null}
          />
          <Row label="Restarts (1h)" {...restarts(p.restartsApi)} />
          <BrowserErrors count={p.clientErrors} now={now} />
        </Service>

        {api.db?.configured && <DatabaseService db={api.db} />}

        {backups?.configured && (
          <Backups backups={backups} restartsScheduler={p.restartsScheduler} now={now} />
        )}

        {p.watchers && <OutsideCheck watchers={p.watchers} now={now} />}

        {/* The box everything runs on. The disk reported is the one under
            the API's data directory (the mirrors and the scrape target
            files), not the container's own: that is the volume whose
            filling up would actually stop UniDash. */}
        <Service name="This host" up={Boolean(sys && !sys.error)} note="No readings." showState={false}>
          <Row label="CPU" value={sys ? `${sys.cpu_percent}%` : '—'} tone={sys?.cpu_percent > 90 ? 'warn' : null} />
          <Row
            label="Memory"
            value={sys ? `${sys.memory_percent}%` : '—'}
            tone={sys?.memory_percent > 90 ? 'warn' : null}
          />
          <Row
            label="Disk (data)"
            value={sys ? `${sys.disk_percent}% · ${formatBytes(sys.disk_free_bytes)} free` : '—'}
            tone={sys?.disk_percent > 90 ? 'crit' : sys?.disk_percent > 80 ? 'warn' : null}
          />
          <Row label="Cores" value={compact(sys?.cores)} />
        </Service>

        {api.perf?.window && <ApiPerformance perf={api.perf} />}

        {/* Shown, never fetched from here: the endpoint refuses anything
            that is not a direct loopback scrape or an admin session, and
            this is where somebody goes looking for the address to scrape. */}
        <div className="stack-metrics">
          <span className="stack-label">Metrics endpoint</span>
          <code className="stack-metrics-path">{METRICS_PATH}</code>
        </div>

        {(health.loading || api.loading) && <div className="stack-loading">refreshing…</div>}
      </div>
    </section>
  )
}
