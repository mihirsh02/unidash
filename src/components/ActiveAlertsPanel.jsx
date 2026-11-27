import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useRefresh } from '../hooks/usePrometheus'
import useAuth from '../hooks/useAuth'
import useStoredState from '../hooks/useStoredState'
import { compareAlerts } from '../lib/alertmanager'
import { formatRelative } from '../lib/format'
import { HISTORY_DAYS } from '../lib/handled'
import { handledText, mayHandle, unacknowledge, unsilence } from '../lib/incidents'
import { BellIcon } from './Icons'
import BoardPanel from './BoardPanel'
import DialogLoading from './DialogLoading'
import GatedAction from './GatedAction'
import HandledList from './HandledList'

// The Silence and Acknowledge dialogs: one small chunk, fetched on the first
// press - most visits press neither.
const AlertActionDialog = lazy(() => import('./AlertActionDialog'))

// How long an action is shown ahead of the API at most (lib/optimistic.js's
// EDIT_LIMIT_MS, for the same reason): the next answer normally confirms it
// within a tick, and a guess never confirmed must not stay on screen.
const OVERLAY_LIMIT_MS = 30_000

// The list scrolls past about six rows (its 340px cap), so a longer memory
// than that would only draw placeholders nobody can see.
const MAX_PLACEHOLDERS = 6
const isRowCount = (n) => Number.isInteger(n) && n >= 0 && n <= MAX_PLACEHOLDERS
const BAR_WIDTHS = [46, 58, 38, 52, 42, 64]

/**
 * Stand-ins for the alert rows while the first answer is out.
 *
 * Built from the row's own classes - the same padding, the same two lines of
 * mono text, the same age-and-badge column that drops under the text on a
 * phone - with a bar where each piece of text will be. The generic Skeleton
 * bars used to stand here: 27px each against a 48px row (74px on a phone),
 * so the panel grew by half again when the alerts landed and pushed the
 * whole Servers panel down with it. A no-break space in each line gives it
 * the text's line height; the badge is kept for its box and not drawn.
 *
 * At least one row: a fleet that was quiet last time is most likely quiet
 * again, and one row is closer to the "Nothing firing" line than none.
 */
function PlaceholderRows({ count }) {
  // A fragment, so each row is a child of .fired-list and takes its gap.
  return (
    <>
      {Array.from({ length: Math.max(count, 1) }, (_, i) => (
        <div key={i} className="fired-alert fired-placeholder" aria-hidden="true">
          <span className="fired-dot" />
          <div className="fired-text">
            <div className="fired-title">
              {'\u00a0'}
              <span className="skeleton-bar" style={{ width: `${BAR_WIDTHS[i % BAR_WIDTHS.length]}%` }} />
            </div>
            <div className="fired-meta">
              {'\u00a0'}
              <span className="skeleton-bar" style={{ width: '24%' }} />
            </div>
          </div>
          <div className="fired-right">
            <span className="fired-age">
              {'\u00a0'}
              <span className="skeleton-bar" />
            </span>
            <span className="alert-severity">{'\u00a0'}</span>
          </div>
        </div>
      ))}
    </>
  )
}

/**
 * One alert: firing, pending, or held back.
 *
 * Pending is the rule's condition already true, with its `for:` wait still
 * running - a server that stopped answering half a minute ago. It is drawn
 * hollow and tagged, so the eye reads "watch this" rather than "act on
 * this", and it becomes a full row on its own when the wait ends.
 *
 * A silenced or inhibited alert stays in the list but is visibly muted: a
 * silence is a decision somebody made and hiding it would make the dashboard
 * disagree with what Alertmanager will actually do.
 */
// Drawn like the rest of Icons.jsx: a tick for "I have this", a struck-out
// bell for "stop telling us", the bell for "tell us again".
const ICON = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  width: '1em',
  height: '1em',
  viewBox: '0 0 24 24',
  'aria-hidden': true,
}
const AckIcon = () => (
  <svg {...ICON}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
)
const MuteIcon = () => (
  <svg {...ICON}>
    <path d="M6 8a6 6 0 0 1 9.7-4.7M18 9c.2 5.5 3 8 3 8H7" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0M3 3l18 18" />
  </svg>
)
const UnmuteIcon = () => (
  <svg {...ICON}>
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </svg>
)

/**
 * The row's actions, for someone who may use them: acknowledge (or take the
 * acknowledgement back) and silence (or lift the silence). Two fixed slots,
 * so the buttons - and the severity badges beside them - line up down the
 * list whichever a row offers. A silence that belongs to a maintenance
 * window is lifted by ending the window, so it offers nothing here.
 */
function AlertActions({ alert, onAct, busy }) {
  const firing = alert.state === 'active'
  const acked = Boolean(alert.acknowledged)
  const silencedHere = alert.state === 'silenced' && alert.silence?.id && !alert.silence.maintenance
  const label = alert.summary || alert.name
  return (
    <span className="fired-actions">
      {firing ? (
        <button
          type="button"
          className={`icon-btn fired-action${acked ? ' fired-action--on' : ''}`}
          onClick={() => onAct(acked ? 'unack' : 'ack', alert)}
          disabled={busy}
          aria-pressed={acked}
          aria-label={acked ? `Remove the acknowledgement of ${label}` : `Acknowledge ${label}`}
          title={acked ? 'Acknowledged - press to take it back' : 'Acknowledge: say you are on it'}
        >
          <AckIcon />
        </button>
      ) : (
        <span className="fired-action fired-action--empty" aria-hidden="true" />
      )}
      {silencedHere ? (
        <button
          type="button"
          className="icon-btn fired-action"
          onClick={() => onAct('unsilence', alert)}
          disabled={busy}
          aria-label={`Unsilence ${label}`}
          title="Lift the silence: deliver this alert again"
        >
          <UnmuteIcon />
        </button>
      ) : alert.state !== 'silenced' ? (
        <button
          type="button"
          className="icon-btn fired-action"
          onClick={() => onAct('silence', alert)}
          disabled={busy}
          aria-label={`Silence ${label}`}
          title="Silence: stop delivering this alert for a while"
        >
          <MuteIcon />
        </button>
      ) : (
        <span className="fired-action fired-action--empty" aria-hidden="true" />
      )}
    </span>
  )
}

function AlertRow({ alert, now, actions = null }) {
  const pending = alert.state === 'pending'
  const muted = !pending && alert.state !== 'active'
  const age = alert.startsAt ? (now - alert.startsAt) / 1000 : null
  const verb = pending ? 'pending' : 'firing'
  const handled = handledText(alert, now)

  return (
    <div
      className={`fired-alert fired-${alert.severity || 'none'}${muted ? ' fired-muted' : ''}${pending ? ' fired-pending' : ''}`}
    >
      <span className="fired-dot" />
      <div className="fired-text">
        <div className="fired-title">
          {alert.summary || alert.name}
          {(muted || pending) && <span className="finding-tag">{alert.state}</span>}
        </div>
        <div className="fired-meta">
          {alert.name}
          {alert.host ? ` · ${alert.host}` : ''}
          {alert.threshold ? ` · limit ${alert.threshold}` : ''}
          {handled.map((part) => (
            <span key={part} className="fired-handled">
              {` · ${part}`}
            </span>
          ))}
        </div>
      </div>
      {/* Timing first, severity last, so the badge is the rightmost thing on
          every row and the badges line up as a column against the panel edge.
          The age is right-aligned in its own fixed column, so it ends hard
          against that badge rather than drifting with the length of the text. */}
      <div className="fired-right">
        <span className="fired-age">{age != null ? `${verb} ${formatRelative(age)}` : ''}</span>
        {alert.severity && (
          <span className={`alert-severity alert-severity-${alert.severity}`}>{alert.severity}</span>
        )}
        {actions}
      </div>
    </div>
  )
}

/**
 * What Prometheus's rules hold right now: firing, and pending.
 *
 * Unlike the bell, which folds these one row per rule, this lists each alert.
 * Nothing here is evaluated in the browser: the rules run on the server every
 * evaluation interval, and this is their result - including the alerts whose
 * `for:` wait is still running, so a machine that has just stopped answering
 * shows up within a scrape or two rather than a minute later. Alertmanager
 * adds only what it alone knows (silences) and, when it is down, the heading
 * says so; the list is unaffected.
 */
// `ready` false: the list cannot be filtered to the grid yet, because the
// inventory has not answered (OverviewView). Placeholders until it is true.
// `countKey`: where the placeholder count below is remembered - the network
// side's list is its own length, and must not size the servers' placeholders.
export default function ActiveAlertsPanel({ shown = null, activeAlerts, ready = true, countKey = 'alertCount' }) {
  const { at: now } = useRefresh()
  const { canWrite, isAdmin, authenticated } = useAuth()
  // "Active" is what is firing; "Handled" is who acknowledged or silenced
  // what over the last 7 or 30 days (HandledList). Signed in only: the
  // record names people. Not remembered - the panel always opens on Active.
  const [tab, setTab] = useState('active')
  const [days, setDays] = useState(HISTORY_DAYS[0])
  const [person, setPerson] = useState('')
  const [people, setPeople] = useState([])
  const handledTab = authenticated && tab === 'handled'
  // Already without the machines the inventory has parked (App.jsx).
  const { alerts: polled, error, unreachable, at } = activeAlerts

  // What an action changed, shown ahead of the API: fingerprint ->
  // { patch, settled(alert), made }. Dropped as soon as an answer agrees
  // with it, or after OVERLAY_LIMIT_MS whatever happened.
  const [overlay, setOverlay] = useState({})
  const [dialog, setDialog] = useState(null)
  const [busy, setBusy] = useState(null)
  const [actionError, setActionError] = useState(null)
  const alerts = useMemo(() => {
    const live = Object.entries(overlay).filter(([, o]) => now - o.made < OVERLAY_LIMIT_MS)
    if (!live.length) return polled
    const byFp = new Map(live)
    return polled
      .map((a) => {
        const o = byFp.get(a.fingerprint)
        return o && !o.settled(a) ? { ...a, ...o.patch } : a
      })
      .sort(compareAlerts)
  }, [polled, overlay, now])

  const show = (alert, patch, settled) =>
    setOverlay((o) => ({ ...o, [alert.fingerprint]: { patch, settled, made: now } }))

  const act = async (kind, alert) => {
    setActionError(null)
    if (kind === 'ack' || kind === 'silence') {
      setDialog({ kind, alert })
      return
    }
    setBusy(alert.fingerprint)
    try {
      if (kind === 'unack') {
        await unacknowledge(alert.amFingerprint || alert.fingerprint)
        show(alert, { acknowledged: null }, (a) => !a.acknowledged)
      } else {
        await unsilence(alert.silence.id)
        show(alert, { state: 'active', silence: null }, (a) => a.state !== 'silenced')
      }
    } catch (err) {
      setActionError(err.message)
    } finally {
      setBusy(null)
    }
  }

  const done = (patch) => {
    const { alert, kind } = dialog
    setDialog(null)
    show(alert, patch, kind === 'ack' ? (a) => Boolean(a.acknowledged) : (a) => a.state === 'silenced')
  }

  // Only the machines the grid is showing. An alert with no server
  // label is about the stack itself and stays whatever the filter.
  const shownIds = useMemo(() => (shown ? new Set(shown.map((s) => s.id)) : null), [shown])
  const inView = (a) => {
    const id = a.labels?.server_id
    return !shownIds || !id || shownIds.has(id)
  }
  // The list and the tallies over it are the same set. The filter used to be
  // applied to the counts only, so with a domain chosen the heading said
  // "1 firing" over a list of every alert in the fleet.
  const listed = alerts.filter(inView)
  const names = useMemo(() => new Map((shown || []).map((s) => [s.id, s.name])), [shown])
  const nameOf = useCallback((id) => names.get(id) || null, [names])
  const eventInView = useCallback(
    (e) => !shownIds || !e.server_id || shownIds.has(e.server_id),
    [shownIds]
  )
  const firing = listed.filter((a) => a.state === 'active')
  const pending = listed.filter((a) => a.state === 'pending')
  const critical = firing.filter((a) => a.severity === 'critical').length

  // How many rows the list held last time, so the placeholder the next load
  // paints is already the height the answer will be. This panel sits above
  // the Servers panel, and every pixel it grows by when the alerts land is a
  // pixel the whole grid moves down. Three on a first visit - the most common
  // morning on the fleets this was measured on - and capped at what the list
  // shows before it scrolls, since rows past that do not change its height.
  const [rememberedCount, setRememberedCount] = useStoredState(countKey, 3, isRowCount)
  const shownCount = Math.min(listed.length, MAX_PLACEHOLDERS)
  useEffect(() => {
    if (at != null && ready && !error && shownCount !== rememberedCount) setRememberedCount(shownCount)
  }, [at, ready, error, shownCount, rememberedCount, setRememberedCount])

  return (
    <BoardPanel className="panel">
      <div className="panel-head">
        <div
          className="panel-title panel-title--alerts"
          title={
            'What Prometheus’s alert rules hold right now. Evaluated on the server ' +
            'every 10s, so it is true whether or not this tab is open. Pending means ' +
            'the condition is already true and the rule’s "for" wait is running; ' +
            'firing is what Alertmanager goes on to deliver.'
          }
        >
          <BellIcon />
          <span>Active alerts</span>
        </div>
        {authenticated && (
          <div className="alerts-tabs" role="tablist" aria-label="Active or handled alerts">
            <button type="button" role="tab" aria-selected={tab === 'active'} onClick={() => setTab('active')}>
              Active
            </button>
            <button type="button" role="tab" aria-selected={tab === 'handled'} onClick={() => setTab('handled')}>
              Handled
            </button>
          </div>
        )}
        {handledTab ? (
          <div className="panel-stats handled-controls">
            <div className="alerts-tabs" role="group" aria-label="How far back">
              {HISTORY_DAYS.map((d) => (
                <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}>
                  {d} days
                </button>
              ))}
            </div>
            <select
              className="handled-person"
              name="handled-person"
              aria-label="Handled by"
              value={person}
              onChange={(e) => setPerson(e.target.value)}
            >
              <option value="">Anyone</option>
              {people.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </div>
        ) : error ? (
          <span className="panel-sub">Prometheus · not connected</span>
        ) : at == null || !ready ? (
          // Nothing to tally before the first answer. This said "nothing
          // firing" while the question was still out - a claim, not a
          // placeholder - and then slid left as the real tallies replaced it.
          <div className="panel-stats" />
        ) : (
          <div className="panel-stats">
            <span className={`panel-summary ${firing.length ? 'pending' : 'clean'}`}>
              {firing.length ? `${firing.length} firing` : 'nothing firing'}
            </span>
            {pending.length > 0 && <span className="panel-summary">{pending.length} pending</span>}
            {critical > 0 && <span className="panel-summary crit">{critical} critical</span>}
            {unreachable && (
              <span className="panel-summary" title="Alertmanager is not answering: rules still evaluate, nothing is delivered">
                not delivering
              </span>
            )}
          </div>
        )}
      </div>

      <div className="fired-list">
        {handledTab ? (
          <HandledList days={days} person={person} nameOf={nameOf} inView={eventInView} onPeople={setPeople} />
        ) : (at == null || !ready) && !error ? (
          // Same reason as TargetsPanel: a one-line 'loading' is 20px and the
          // list is ~233px, so the placeholder WAS the shift. Rows in the
          // alert's own box, as many as there were last time - see
          // PlaceholderRows.
          //
          // Only before the first answer. `loading` is true again on every
          // tick until that tick lands, and keyed on it a quiet fleet swapped
          // "Nothing firing" for three bars and back every refresh.
          <PlaceholderRows count={rememberedCount} />
        ) : error ? (
          <div className="panel-empty panel-error">{error}</div>
        ) : listed.length === 0 ? (
          <div className="panel-empty">
            Nothing firing or pending. Rules are evaluated by Prometheus, so this stays true whether
            or not anyone has the dashboard open.
          </div>
        ) : (
          listed.map((alert) => (
            <AlertRow
              key={alert.fingerprint}
              alert={alert}
              now={now}
              actions={
                // A writer's rows all carry the two slots, so the badges line
                // up; the buttons are only in the ones this account may act on.
                <GatedAction gated={!canWrite}>
                  {mayHandle(alert, { canWrite, isAdmin }) ? (
                    <AlertActions alert={alert} onAct={act} busy={busy === alert.fingerprint} />
                  ) : (
                    <span className="fired-actions" aria-hidden="true" />
                  )}
                </GatedAction>
              }
            />
          ))
        )}
      </div>
      {actionError && (
        <div className="panel-error fired-action-error" role="alert">
          {actionError}
        </div>
      )}
      {dialog && (
        <Suspense fallback={<DialogLoading />}>
          <AlertActionDialog kind={dialog.kind} alert={dialog.alert} onClose={() => setDialog(null)} onDone={done} />
        </Suspense>
      )}
    </BoardPanel>
  )
}
