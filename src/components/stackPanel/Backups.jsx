import { formatBytes, formatDateTime, formatDuration } from '../../lib/format'
import { ago, restarts } from './format'
import { Row, Service } from './Service'

/** A backup is fresh for a day and a bit: the schedule is nightly, and BackupStale allows 26 hours. */
const BACKUP_FRESH_SECONDS = 26 * 3600

/** A scheduled check (the drill, the rehearsal): whether its last run failed. */
const failing = (job) => job?.last_failure != null && job.last_failure > (job.last_success ?? 0)

/**
 * The newest backup's history - Prometheus's TSDB and Alertmanager's
 * silences (deploy/backup.py) - or null where the scheduler recorded none,
 * which is a stack not asked to keep it. Amber when a part is missing, as
 * BackupHistoryMissing is a warning: the database in the run is still fine.
 */
function historyRow(backup) {
  const tsdb = backup?.last_tsdb_ok
  const silences = backup?.last_alertmanager_ok
  if (tsdb == null && silences == null) return null
  const parts = [
    tsdb == null ? null : tsdb ? `TSDB ${formatBytes(backup.last_tsdb_bytes)}` : 'no TSDB',
    silences == null ? null : silences ? 'silences' : 'no silences',
  ].filter(Boolean)
  return { value: parts.join(' · '), tone: tsdb === false || silences === false ? 'warn' : null }
}

/**
 * The nightly backup, the weekly restore drill and the monthly restore
 * rehearsal, from the scheduler's status file - the same file BackupStale
 * and BackupShrank read. Until now the only sign of a backup was an alert
 * when one stopped; this is the place to glance and see "02:30, 41 MB,
 * drill passed Sunday" before anything is wrong.
 */
export default function Backups({ backups, restartsScheduler, now }) {
  const backup = backups?.jobs?.backup
  const drill = backups?.jobs?.drill
  const rehearsal = backups?.jobs?.rehearsal
  const history = historyRow(backup)
  return (
    <Service
      name="Backups"
      up={Boolean(backups.present && backup?.last_success)}
      version={null}
      note={
        !backups.present
          ? 'No status yet: has the scheduler run? It writes its first record on its first run.'
          : backup?.last_failure && !backup?.last_success
            ? `Every run so far has failed, the last ${ago(backup.last_failure, now)}.`
            : 'No backup has run yet.'
      }
    >
      <Row
        label="Last backup"
        value={`${ago(backup?.last_success, now)}${backup?.last_size_bytes != null ? ` · ${formatBytes(backup.last_size_bytes)}` : ''}`}
        tone={
          backup?.last_success == null
            ? null
            : now - backup.last_success > BACKUP_FRESH_SECONDS
              ? 'crit'
              : backup.last_exit_code === 0 || backup.last_exit_code === 3
                ? 'ok'
                : 'warn'
        }
      />
      {backup?.last_database_bytes != null && (
        <Row
          label="Database dump"
          value={`${formatBytes(backup.last_database_bytes)}${backup.previous_database_bytes != null ? ` · was ${formatBytes(backup.previous_database_bytes)}` : ''}`}
          tone={
            backup.previous_database_bytes > 0 && backup.last_database_bytes < backup.previous_database_bytes / 2
              ? 'crit'
              : null
          }
        />
      )}
      {backup?.last_failure != null && backup.last_failure > (backup.last_success ?? 0) && (
        <Row label="Last failure" value={ago(backup.last_failure, now)} tone="crit" />
      )}
      {/* backup.py's exit 3: the local run is good, only the copy to the share failed. */}
      {backup?.last_exit_code === 3 && <Row label="Share copy" value="FAILED" tone="crit" />}
      {history && <Row label="History" value={history.value} tone={history.tone} />}
      <Row label="Next backup" value={backup?.next_run != null ? formatDateTime(backup.next_run * 1000) : '—'} />
      <Row
        label="Restore drill"
        value={
          drill?.last_success != null
            ? `passed ${ago(drill.last_success, now)}`
            : drill?.last_failure != null
              ? `FAILED ${ago(drill.last_failure, now)}`
              : 'not yet run'
        }
        tone={
          drill?.last_failure != null && drill.last_failure > (drill.last_success ?? 0)
            ? 'crit'
            : drill?.last_success != null
              ? 'ok'
              : null
        }
      />
      {/* The monthly whole-stack rehearsal (deploy/restore-rehearsal.py):
          settings, inventory and database restored and an API started
          on them. Its reason is shown when it fails - "the accounts
          differ" is worth knowing before opening a terminal. */}
      <Row
        label="Restore rehearsal"
        value={
          failing(rehearsal)
            ? `FAILED ${ago(rehearsal.last_failure, now)}`
            : rehearsal?.last_success != null
              ? `passed ${ago(rehearsal.last_success, now)}`
              : 'not yet run'
        }
        tone={failing(rehearsal) ? 'crit' : rehearsal?.last_success != null ? 'ok' : null}
      />
      {failing(rehearsal) && rehearsal.last_reason && (
        <Row label="Rehearsal failure" value={rehearsal.last_reason} tone="crit" />
      )}
      <Row label="Scheduler restarts (1h)" {...restarts(restartsScheduler)} />
      {backups.downtime?.last && (
        <Row
          label="Last downtime"
          value={`${formatDuration(backups.downtime.last.duration_seconds)} · ${ago(backups.downtime.last.end, now)}${backups.downtime.count > 1 ? ` · ${backups.downtime.count} recorded` : ''}`}
          tone={now - backups.downtime.last.end < 86400 ? 'warn' : null}
        />
      )}
    </Service>
  )
}
