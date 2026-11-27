import { useEffect, useMemo, useRef, useState } from 'react'
import useDismiss from '../hooks/useDismiss'
import { useRefresh } from '../hooks/usePrometheus'
import useStoredState from '../hooks/useStoredState'
import { ALERT_SEVERITY_RANK } from '../lib/alertmanager'
import { formatRelative } from '../lib/format'
import { BellIcon, XIcon } from './Icons'

const isStringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string')
// id -> unix ms when the dismissal lapses
const isExpiryMap = (v) =>
  v != null && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((t) => typeof t === 'number')

// How long a dismissed notification stays gone. Long enough that a reload,
// or coming back after lunch, does not resurface what you already saw; short
// enough that a problem still standing that evening rings again.
const DISMISS_MS = 3 * 3600 * 1000

// What each rule is about, in plain words, for the row's title. A rule not
// listed here shows its own name, which is at least true. CPU, memory and
// disk name no number: each server has its own line (lib/thresholds.js), so
// one row folding several machines cannot say one.
const RULE_TITLE = {
  ServerDown: 'Server unreachable',
  CPUTemperatureHigh: 'CPU above 90°C',
  DiskTemperatureHigh: 'Disk above 65°C',
  HighCPULinux: 'CPU over its limit',
  HighCPUWindows: 'CPU over its limit',
  HighMemoryLinux: 'Memory over its limit',
  HighMemoryWindows: 'Memory over its limit',
  DiskFullLinux: 'Disk over its limit',
  DiskFullWindows: 'Disk over its limit',
  DiskFillingUpLinux: 'Disk runs out within 4 days',
  DiskFillingUpWindows: 'Disk runs out within 4 days',
  WindowsServiceNotRunning: 'Service not running',
  SystemdUnitFailed: 'systemd unit failed',
  WindowsUpdatesPending: 'Windows updates pending',
  WindowsCriticalUpdatePending: 'Critical Windows update pending',
  SecurityUpdatesPendingLinux: 'Security updates pending',
  RebootRequiredLinux: 'Reboot required',
}

// The alert severities' ranking, shared with the Active alerts panel's sort
// so the two never disagree about what comes first. The system rows below
// borrow the same vocabulary ('info', 'warning') and rank by it too.
const SEVERITY_RANK = ALERT_SEVERITY_RANK

// A trashed server this close to deletion is worth a word.
const TRASH_WARNING_SECONDS = 24 * 3600

/**
 * Fold firing alerts into one row per rule: "Server unreachable - anish,
 * vx-developer, vaishnavi", with how many and how bad. Three machines down
 * for the same reason is one thing to know, not three.
 */
function alertRows(firing) {
  const groups = new Map()
  for (const a of firing) {
    const title = RULE_TITLE[a.name] || a.name
    if (!groups.has(title)) {
      groups.set(title, { key: `alert:${title}`, title, rules: new Set(), hosts: [], severity: null, since: null, ids: [] })
    }
    const g = groups.get(title)
    g.rules.add(a.name)
    if (a.host && !g.hosts.includes(a.host)) g.hosts.push(a.host)
    if ((SEVERITY_RANK[a.severity] || 0) >= (SEVERITY_RANK[g.severity] || 0)) g.severity = a.severity || g.severity
    if (a.startsAt && (g.since == null || a.startsAt < g.since)) g.since = a.startsAt
    g.ids.push(a.fingerprint)
  }
  return [...groups.values()].map((g) => ({
    ...g,
    meta: g.hosts.join(', ') || [...g.rules].join(', '),
    count: g.hosts.length || g.ids.length,
    hint: [...g.rules].join(', '),
  }))
}

/**
 * What Alertmanager cannot tell you, because no rule fires for it: the
 * inventory's own state. Each has an id that changes when the situation
 * does, so dismissing one stays dismissed until it is genuinely new.
 */
function systemRows(fleet, unreachable, now) {
  const rows = []

  const pending = fleet.filter((s) => s.state === 'pending')
  if (pending.length) {
    rows.push({
      key: 'pending',
      title: `${pending.length} machine${pending.length === 1 ? '' : 's'} awaiting approval`,
      meta: pending.map((s) => s.name).join(', '),
      severity: 'info',
      count: pending.length,
      ids: pending.map((s) => `pending:${s.id}`),
      hint: 'Self-registered and scraped, but not yet in the fleet. Click to review.',
      view: 'pending',
    })
  }

  const expiring = fleet.filter(
    (s) => s.state === 'trashed' && s.expires_at && new Date(s.expires_at).getTime() - now < TRASH_WARNING_SECONDS * 1000
  )
  if (expiring.length) {
    rows.push({
      key: 'trash',
      title: `${expiring.length} server${expiring.length === 1 ? '' : 's'} deleted within a day`,
      meta: expiring.map((s) => s.name).join(', '),
      severity: 'warning',
      count: expiring.length,
      // Keyed by day so the same server does not re-ring every tick, but
      // does once more on its final day.
      ids: expiring.map((s) => `trash:${s.id}:${Math.floor(new Date(s.expires_at).getTime() / 86400000)}`),
      hint: 'Leaves the trash for good unless restored. Click to open the trash.',
      view: 'trashed',
    })
  }

  if (unreachable) {
    rows.push({
      key: 'am',
      title: 'Alertmanager is not running',
      meta: 'alerts still show here; nothing is delivered to mail, chat or push',
      severity: 'warning',
      count: null,
      ids: ['am:down'],
      hint: 'Start it with: alertmanager --config.file=prometheus/alertmanager.yml',
    })
  }

  return rows
}

/**
 * The bell: what needs a person, and whether you have seen it yet.
 *
 * Two sources. Alertmanager's firing alerts, folded one row per rule - the
 * same alerts the Active alerts panel lists, never a threshold re-evaluated
 * in this tab. And the inventory's own state, which no rule covers: machines
 * awaiting approval, servers about to leave the trash, Alertmanager itself
 * being down.
 *
 * Read and dismissed state are per browser, in localStorage, keyed by the
 * ids of what each row stands for. Opening the bell reads everything
 * showing. Dismissing hides a row for three hours - across reloads - and
 * for a row that changes meanwhile (a new host joins the group), the new
 * part is not covered by the old dismissal and the row comes back.
 */
// Desktop notifications, when the operator has asked for them and the browser
// has agreed. The dashboard is a wall display as often as a tab, and the badge
// only works when somebody is looking at it.
//
// Deliberately narrow: this notifies about rows the bell would show as new,
// and nothing else, so the two cannot tell different stories. It also only
// works while the page is open - a browser tab is not an alerting system,
// which is what Alertmanager and the Cliq relay are for (see notify.py).
const CAN_NOTIFY = typeof window !== 'undefined' && 'Notification' in window
const isBool = (v) => typeof v === 'boolean'
//: How many separate notifications one refresh may raise before the rest are
//: folded into a single "and N more". Five alerts arriving together is one
//: event to a person, not five.
const MAX_AT_ONCE = 3

function notify(row) {
  try {
    const n = new Notification(row.title, {
      body: row.meta || undefined,
      // The row's own key, so a repeat of the same problem replaces its
      // notification rather than stacking another copy of it.
      tag: `unidash:${row.key}`,
      // A critical alert stays until it is acknowledged; anything less
      // behaves like every other notification and fades.
      requireInteraction: row.severity === 'critical',
      silent: row.severity !== 'critical',
    })
    n.onclick = () => {
      window.focus()
      n.close()
    }
  } catch {
    // Some browsers throw rather than resolve when notifications are blocked
    // mid-session. Nothing to do about it here; the badge still works.
  }
}

export default function NotificationsMenu({ fleet = [], onStatusFilter, activeAlerts }) {
  const { at: now } = useRefresh()
  const { alerts, unreachable, loading: alertsLoading, error: alertsError } = activeAlerts
  // Firing, and for a machine the inventory still counts as active - the
  // list arrives already filtered for the latter (App.jsx).
  const firing = useMemo(() => alerts.filter((a) => a.state === 'active'), [alerts])

  const rows = useMemo(() => {
    const all = [...alertRows(firing), ...systemRows(fleet, unreachable, now)]
    return all.sort(
      (a, b) => (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0) || (b.count || 0) - (a.count || 0)
    )
  }, [firing, fleet, unreachable, now])

  const [seen, setSeen] = useStoredState('seenAlerts', [], isStringList)
  // The stored shape changed from a list of ids to id -> expiry; the guard
  // rejects the old list and falls back to empty, which is the right start.
  const [dismissed, setDismissed] = useStoredState('dismissedUntil', {}, isExpiryMap)
  const [open, setOpen] = useState(false)
  const [desktop, setDesktop] = useStoredState('desktopAlerts', false, isBool)
  const rootRef = useRef(null)
  // What has already been raised as a desktop notification. Separate from
  // `seen`: opening the bell marks everything read, and that must not be what
  // decides whether the next refresh notifies. A ref rather than state - it is
  // read and written inside an effect and nothing renders from it.
  const notified = useRef(null)

  const allIds = useMemo(() => rows.flatMap((r) => r.ids), [rows])
  const isDismissed = (id) => (dismissed[id] || 0) > now
  const showing = rows.filter((r) => !r.ids.every(isDismissed))
  const isUnread = (r) => r.ids.some((id) => !seen.includes(id))
  // The badge counts rows, not the alerts folded into them: three machines
  // down for one reason is one notification, and the row already says "3".
  const unread = showing.filter(isUnread)
  const unreadCount = unread.length
  const critical = unread.some((r) => r.severity === 'critical')

  const markRead = (r) => setSeen((prev) => [...new Set([...prev, ...r.ids])])
  const dismissIds = (ids) =>
    setDismissed((prev) => ({ ...prev, ...Object.fromEntries(ids.map((id) => [id, Date.now() + DISMISS_MS])) }))
  const dismiss = (r) => {
    markRead(r)
    dismissIds(r.ids)
  }
  // Looking is reading: opening the bell clears the badge and the outlines.
  // On the click, not in an effect, so a row arriving while the bell is open
  // still shows as new until the next look.
  const toggle = () => {
    if (!open) setSeen(allIds)
    setOpen((o) => !o)
  }
  const dismissAll = () => {
    setSeen(allIds)
    dismissIds(allIds)
  }

  // Turning it on asks the browser, which may say no - or may have said no
  // before, permanently, in which case only the browser's own site settings
  // can undo it and the toggle would otherwise lie about being on.
  const toggleDesktop = async () => {
    if (desktop) {
      setDesktop(false)
      return
    }
    if (!CAN_NOTIFY) return
    const permission =
      Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
    setDesktop(permission === 'granted')
    // A fresh baseline, so switching it on does not immediately announce
    // everything that was already standing.
    notified.current = null
  }

  const desktopLabel = !CAN_NOTIFY
    ? 'this browser cannot'
    : Notification.permission === 'denied'
      ? 'blocked by the browser'
      : desktop
        ? 'desktop: on'
        : 'desktop: off'

  // Raise a desktop notification for anything the bell would call new.
  //
  // The first settled pass only takes a baseline: opening the dashboard during
  // an incident should not replay every standing alert as a fresh one. From
  // then on, a row whose ids are not in the baseline is something that has
  // just happened, and that is what gets through.
  useEffect(() => {
    if (!CAN_NOTIFY || !desktop || Notification.permission !== 'granted') return
    // An unsettled list is not an empty one - the same reasoning as the
    // pruning below. Notifying from a half-loaded refresh would announce
    // alerts that never went away.
    if (alertsLoading || alertsError) return

    const live = showing.filter((r) => !r.ids.every(isDismissed))
    if (notified.current === null) {
      notified.current = new Set(live.flatMap((r) => r.ids))
      return
    }

    const fresh = live.filter((r) => r.ids.some((id) => !notified.current.has(id)))
    for (const row of fresh) row.ids.forEach((id) => notified.current.add(id))
    // Drop what has gone, so a problem that returns after being fixed
    // notifies again rather than staying silent for ever.
    const stillLive = new Set(allIds)
    notified.current = new Set([...notified.current].filter((id) => stillLive.has(id)))

    if (!fresh.length) return
    fresh.slice(0, MAX_AT_ONCE).forEach(notify)
    if (fresh.length > MAX_AT_ONCE) {
      notify({
        key: 'more',
        title: `and ${fresh.length - MAX_AT_ONCE} more`,
        meta: 'Open UniDash to see the rest',
        severity: 'warning',
      })
    }
  }, [showing, allIds, desktop, alertsLoading, alertsError]) // eslint-disable-line react-hooks/exhaustive-deps

  // Housekeeping, so the stored state stays the size of the fleet's worst day
  // rather than its whole history: a dismissal is dropped once it has lapsed,
  // and a read mark once its alert has gone.
  //
  // Read marks are pruned only against a *settled* alert list. While the
  // fetch is in flight, or when Alertmanager is not answering, the alert rows
  // are simply absent - not gone - and pruning against that would forget
  // every mark, so each alert rings again as new the moment Alertmanager is
  // back. The guard is the fetch state itself, not `rows.length`: the system
  // rows (pending machines, the trash, "Alertmanager is not running") are
  // built locally and can make the list non-empty while the alerts half of
  // it has not arrived at all. Lapsed dismissals are a matter of time alone
  // and are dropped regardless.
  useEffect(() => {
    if (!alertsLoading && !alertsError) {
      const live = new Set(allIds)
      const keptSeen = seen.filter((id) => live.has(id))
      if (keptSeen.length !== seen.length) setSeen(keptSeen)
    }
    const lapsed = Object.keys(dismissed).filter((id) => dismissed[id] <= now)
    if (lapsed.length) {
      setDismissed((prev) => {
        const next = { ...prev }
        for (const id of lapsed) delete next[id]
        return next
      })
    }
  }, [alertsLoading, alertsError, allIds, seen, dismissed, now, setSeen, setDismissed])

  useDismiss(open, setOpen, rootRef)

  const openView = (r) => {
    if (!r.view || !onStatusFilter) return
    markRead(r)
    onStatusFilter(r.view)
    setOpen(false)
  }

  return (
    <div className="notif-menu" ref={rootRef}>
      <button
        type="button"
        className={`icon-btn notif-bell ${open ? 'open' : ''} ${unreadCount ? 'has-unread' : ''} ${critical ? 'is-critical' : ''}`}
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={unreadCount ? `${unreadCount} unread notifications` : 'Notifications'}
        title={
          unreadCount
            ? `${unreadCount} new notification${unreadCount === 1 ? '' : 's'}`
            : showing.length
              ? `${showing.length} showing, all read`
              : 'Nothing to report'
        }
      >
        <BellIcon />
        {unreadCount > 0 && <span className="notif-badge">{unreadCount > 9 ? '9+' : unreadCount}</span>}
      </button>

      {open && (
        <div className="notif-pop" role="dialog" aria-label="Notifications">
          <div className="notif-head">
            <span className="notif-title">Notifications</span>
            <button
              type="button"
              className={`link-btn notif-desktop${desktop ? ' is-on' : ''}`}
              onClick={toggleDesktop}
              disabled={!CAN_NOTIFY || Notification.permission === 'denied'}
              title={
                CAN_NOTIFY && Notification.permission === 'denied'
                  ? 'Your browser has blocked notifications for this site; turn them back on in its site settings'
                  : 'Raise a desktop notification when something new fires. Only while this page is open.'
              }
            >
              {desktopLabel}
            </button>
            {showing.length > 0 ? (
              <button type="button" className="link-btn" onClick={dismissAll} title="Hide everything showing for three hours">
                Clear
              </button>
            ) : (
              <span className="notif-sub">nothing to report</span>
            )}
          </div>

          {showing.length === 0 ? (
            <div className="notif-empty">
              {rows.length
                ? 'Everything here has been dismissed. It comes back in three hours if it is still standing.'
                : 'All quiet. Alerts and anything needing approval appear here.'}
            </div>
          ) : (
            <ul className="notif-list">
              {showing.map((r) => {
                const age = r.since ? (now - r.since) / 1000 : null
                const unreadRow = isUnread(r)
                const Body = r.view ? 'button' : 'div'
                return (
                  <li key={r.key} className={`row row-${r.severity || 'none'}${unreadRow ? ' row-unread' : ''}`}>
                    <span className="row-dot" />
                    <Body
                      className={`row-main${r.view ? ' row-link' : ''}`}
                      title={[r.meta, r.hint].filter(Boolean).join(' · ')}
                      {...(r.view ? { type: 'button', onClick: () => openView(r) } : {})}
                    >
                      <div className="row-name">{r.title}</div>
                      <div className="row-meta">
                        {r.meta}
                        {age != null ? ` · firing ${formatRelative(age)}` : ''}
                      </div>
                    </Body>
                    <div className="row-right">
                      <span className="row-count">{r.count ?? ''}</span>
                      {r.severity && <span className={`alert-severity alert-severity-${r.severity}`}>{r.severity}</span>}
                      <span className="row-actions">
                        <button
                          type="button"
                          className="icon-btn row-action"
                          onClick={() => dismiss(r)}
                          aria-label="Dismiss"
                          title="Dismiss for three hours"
                        >
                          <XIcon />
                        </button>
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
