import { useCallback, useEffect, useRef, useState } from 'react'
import { formatDateTime, formatDuration } from '../lib/format'
import {
  MAINTENANCE_DURATIONS,
  MAINTENANCE_MAX_MINUTES,
  MAINTENANCE_MAX_WEEKLY_MINUTES,
  MAINTENANCE_MIN_MINUTES,
  REASON_MAX,
  createMaintenance,
  deleteMaintenance,
  endMaintenance,
  listMaintenance,
  localInputValue,
  maintenanceBody,
  minutesOf,
  weeklyText,
} from '../lib/incidents'

const WEEKDAY = new Intl.DateTimeFormat([], { weekday: 'long' })
const CLOCK = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' })

/** When a window is, in one line. */
function whenText(w) {
  if (w.recurrence === 'weekly') {
    const tail = w.current
      ? ` · on now, until ${formatDateTime(w.current.ends_at)}`
      : w.next
        ? ` · next ${formatDateTime(w.next.starts_at)}`
        : ''
    return weeklyText(w, formatDuration) + tail
  }
  if (w.current) return `Now, until ${formatDateTime(w.current.ends_at)}`
  return `${formatDateTime(w.starts_at)} to ${formatDateTime(w.ends_at)}`
}

/** An hour from now, on the minute: where "at a time" starts from. */
function inAnHour(now) {
  const d = new Date(now + 3600_000)
  d.setSeconds(0, 0)
  return localInputValue(d)
}

/**
 * The maintenance windows of one server or one domain: the ones open now and
 * the ones planned, and - for someone who may - a form to plan another and a
 * way to end one early.
 *
 * Used by MaintenanceDialog (a server) and inside DomainsDialog (a domain).
 * While a window is open, UniDash holds an Alertmanager silence over its
 * servers (backend maintenance.py); ending it lifts the silence within
 * seconds.
 *
 * @param canEdit  may this account change these windows (the API checks again)
 * @param now      ms, from the caller's refresh clock
 */
export default function MaintenancePanel({ serverId = null, domainId = null, scopeName, canEdit, now, onChanged }) {
  const [windows, setWindows] = useState(null)
  const [listError, setListError] = useState(null)
  const [reloadKey, setReloadKey] = useState(0)
  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  const [when, setWhen] = useState('now')
  const [at, setAt] = useState(() => inAnHour(now))
  const [choice, setChoice] = useState(String(MAINTENANCE_DURATIONS[1].minutes))
  const [hours, setHours] = useState('3')
  const [weekly, setWeekly] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const reasonRef = useRef(null)

  useEffect(() => {
    const ac = new AbortController()
    listMaintenance({ serverId, domainId }, ac.signal)
      .then((rows) => {
        if (ac.signal.aborted) return
        // A server's list also carries its domain's windows; a domain's
        // panel shows only the domain's own.
        setWindows((Array.isArray(rows) ? rows : []).filter((w) => !domainId || w.domain_id === domainId))
        setListError(null)
      })
      .catch((err) => {
        if (!ac.signal.aborted && err.name !== 'AbortError') setListError(err.message)
      })
    return () => ac.abort()
  }, [serverId, domainId, reloadKey])

  const minutes = choice === 'custom' ? minutesOf(hours, 'hours') : Number(choice)
  const ceiling = weekly ? MAINTENANCE_MAX_WEEKLY_MINUTES : MAINTENANCE_MAX_MINUTES
  const inRange = minutes != null && minutes >= MAINTENANCE_MIN_MINUTES && minutes <= ceiling
  const startDate = when === 'at' && at ? new Date(at) : null
  const startValid = when === 'now' || (startDate && Number.isFinite(startDate.getTime()))
  const firstStart = startDate && Number.isFinite(startDate.getTime()) ? startDate : new Date(now)
  const ready = canEdit && inRange && startValid && reason.trim().length > 0 && !busy

  const changed = () => {
    reload()
    onChanged?.()
  }

  const submit = async (e) => {
    e.preventDefault()
    if (!ready) return
    setBusy(true)
    setError(null)
    try {
      await createMaintenance(maintenanceBody({ serverId, domainId, startAt: startDate, minutes, weekly, reason }))
      setReason('')
      changed()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const run = async (action) => {
    setBusy(true)
    setError(null)
    try {
      await action()
      changed()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="maint-panel">
      <p className="field-hint">
        While a window is open, alerts for {scopeName} are silenced in Alertmanager: they still
        show on the dashboard, marked silenced, and nothing is sent to Cliq.
      </p>

      {listError && <div className="panel-error modal-error">{listError}</div>}
      {windows == null ? (
        !listError && <p className="panel-empty">Loading…</p>
      ) : windows.length === 0 ? (
        <p className="panel-empty">Nothing planned.</p>
      ) : (
        <ul className="domain-list maint-list">
          {windows.map((w) => (
            <li key={w.id} className={`domain-row maint-row maint-row--${w.state}`}>
              <span className={`finding-tag${w.state === 'active' ? ' finding-tag--info' : ''}`}>
                {w.state === 'active' ? 'Open' : 'Planned'}
              </span>
              <span className="maint-main">
                <span className="domain-name-text">{w.reason}</span>
                <span className="domain-desc">
                  {whenText(w)}
                  {w.domain_id && serverId ? ' · whole domain' : ''}
                  {w.created_by ? ` · by ${w.created_by}` : ''}
                </span>
              </span>
              {canEdit && (!w.domain_id || domainId) && (
                w.state === 'active' ? (
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={busy}
                    onClick={() => run(() => endMaintenance(w.id))}
                    title={w.recurrence === 'weekly' ? 'End it now and stop repeating' : 'End it now and lift the silence'}
                  >
                    End now
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={busy}
                    onClick={() => run(() => deleteMaintenance(w.id))}
                    aria-label={`Cancel the window: ${w.reason}`}
                  >
                    Cancel
                  </button>
                )
              )}
            </li>
          ))}
        </ul>
      )}

      {canEdit && (
        <form className="maint-form" onSubmit={submit}>
          <h3 className="maint-form-title">Plan a window</h3>
          <div className="alert-action-row">
            <label className="field">
              <span className="field-label">Starts</span>
              <select name="maintenance-when" value={when} onChange={(e) => setWhen(e.target.value)} disabled={busy}>
                <option value="now">Now</option>
                <option value="at">At a time…</option>
              </select>
            </label>
            {when === 'at' && (
              <label className="field">
                <span className="field-label">At</span>
                <input name="maintenance-at" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} disabled={busy} required />
              </label>
            )}
            <label className="field">
              <span className="field-label">For</span>
              <select name="maintenance-duration" value={choice} onChange={(e) => setChoice(e.target.value)} disabled={busy}>
                {MAINTENANCE_DURATIONS.map((d) => (
                  <option key={d.minutes} value={d.minutes}>
                    {d.label}
                  </option>
                ))}
                <option value="custom">Custom…</option>
              </select>
            </label>
            {choice === 'custom' && (
              <label className="field alert-action-amount">
                <span className="field-label">Hours</span>
                <input name="maintenance-hours" type="number" min="0.1" step="0.5" value={hours} onChange={(e) => setHours(e.target.value)} disabled={busy} />
              </label>
            )}
          </div>
          <label className="checkbox-field maint-weekly">
            <input type="checkbox" name="maintenance-weekly" checked={weekly} onChange={(e) => setWeekly(e.target.checked)} disabled={busy} />
            <span>
              Repeat every {WEEKDAY.format(firstStart)} at {CLOCK.format(firstStart)}
            </span>
          </label>
          {!inRange && (
            <p className="field-hint field-hint--warn" role="status">
              {weekly ? 'A weekly window lasts from 5 minutes to just under a week.' : 'A window lasts from 5 minutes to 30 days.'}
            </p>
          )}
          <label className="field">
            <span className="field-label">Reason</span>
            <input
              name="maintenance-reason"
              ref={reasonRef}
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={REASON_MAX}
              placeholder="Kernel update, disk swap…"
              required
              disabled={busy}
            />
          </label>
          {error && (
            <div className="panel-error modal-error" role="alert">
              {error}
            </div>
          )}
          <div className="modal-actions">
            <button type="submit" className="primary-btn" disabled={!ready}>
              {busy ? 'Saving…' : 'Plan window'}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
