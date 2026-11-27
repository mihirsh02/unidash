// ---------------------------------------------------------------------------
// The Monitoring stack tab's own polling
// ---------------------------------------------------------------------------
// The API's health, performance, database and backups while the admin
// panel's Monitoring stack tab is open (components/StackPanel.jsx and
// stackPanel/), its configuration problems while a Super Admin has any page
// open (Dashboard.jsx), and the browsers' error reports while that list is
// open. Each on its own timer, not the page's refresh clock, and none while
// the tab is hidden.
// ---------------------------------------------------------------------------

import { useEffect, useState } from 'react'
import {
  fetchApiHealth,
  fetchApiPerformance,
  fetchBackups,
  fetchClientErrors,
  fetchConfig,
  fetchDatabase,
} from '../lib/diagnostics'

/**
 * The API's own health and performance, while the Monitoring stack tab is
 * open.
 *
 * Polled on its own short timer rather than the page's refresh clock: the
 * clock is minutes long by design (it drives Prometheus queries for a whole
 * fleet), and a process memory figure that updates every two minutes is not
 * worth the space it takes. Stops the moment the tab is left (StackPanel
 * unmounts).
 */
export function useApiDiagnostics() {
  const [state, setState] = useState({ health: null, perf: null, db: null, backups: null, error: null, loading: false })

  useEffect(() => {
    const controller = new AbortController()
    let live = true
    // One round at a time. The timer does not wait for an answer, so an API
    // slower than five seconds - the case this tab is opened to look at -
    // used to have round after round piling up behind it.
    let busy = false

    const load = async () => {
      if (busy || document.hidden) return
      busy = true
      try {
        const [health, perf, db, backups] = await Promise.all([
          fetchApiHealth(controller.signal),
          // A viewer never gets here - the tab is the Super Admin's - but a
          // session that lapsed while the tab sat open would, so its failure
          // must not blank out the health beside it.
          fetchApiPerformance(controller.signal).catch(() => null),
          fetchDatabase(controller.signal).catch(() => null),
          fetchBackups(controller.signal).catch(() => null),
        ])
        if (live) setState({ health, perf, db, backups, error: null, loading: false })
      } catch (err) {
        if (live && err.name !== 'AbortError') {
          setState((prev) => ({ ...prev, error: err.message, loading: false }))
        }
      } finally {
        busy = false
      }
    }

    setState((prev) => ({ ...prev, loading: true }))
    load()
    const timer = setInterval(load, 5000)
    return () => {
      live = false
      clearInterval(timer)
      controller.abort()
    }
  }, [])

  return state
}

/**
 * What the API itself says is wrong with how it is configured - the same
 * list it logs at startup (app/settings.py: a misspelled variable, a missing
 * secret key, a risky combination). The log is where nobody looks after a
 * deploy; a Super Admin sees the count every day (ConfigCount.jsx: on the
 * account menu's Admin panel and on the admin panel's Monitoring stack tab,
 * which lists them).
 *
 * Asked once for the whole page, by the Dashboard, whenever a Super Admin has
 * it open - not only while the tab is, since the count is what sends them
 * there - and handed down; StackPanel asks for itself only when it is drawn
 * without that list. Rarely: configuration only changes when the API
 * restarts, so every five minutes is plenty. Not while the browser tab is
 * hidden, like every other poller; coming back asks at once if a round fell
 * due meanwhile. `enabled` false - anyone but a Super Admin - asks nothing.
 */
const CONFIG_EVERY_MS = 5 * 60 * 1000

export function useConfigProblems(enabled) {
  const [problems, setProblems] = useState([])
  useEffect(() => {
    if (!enabled) return undefined
    const controller = new AbortController()
    let last = 0
    const load = () => {
      if (document.hidden) return
      last = Date.now()
      fetchConfig(controller.signal)
        .then((c) => setProblems((c.problems || []).filter((p) => p.level !== 'info')))
        // A lapsed session or an API restarting: keep the last answer, which
        // is still the best one there is.
        .catch(() => {})
    }
    const onVisible = () => {
      if (Date.now() - last >= CONFIG_EVERY_MS) load()
    }
    load()
    const timer = setInterval(load, CONFIG_EVERY_MS)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      controller.abort()
    }
  }, [enabled])
  // Signed out or demoted since the last answer: show nothing rather than
  // clearing state inside the effect.
  return enabled ? problems : NO_PROBLEMS
}

const NO_PROBLEMS = []

/**
 * The errors browsers reported (lib/clientErrors.js), while the list is open:
 * once on opening and then on the same five-second clock as the rest of the
 * tab. The API keeps the last fifty in memory, so this is what has
 * failed recently and where - the count beside it comes from Prometheus and
 * covers the whole day.
 */
export function useClientErrors(enabled) {
  const [state, setState] = useState({ entries: null, error: null })
  useEffect(() => {
    if (!enabled) return undefined
    const controller = new AbortController()
    const load = () => {
      if (document.hidden) return
      fetchClientErrors(controller.signal)
        .then((body) => setState({ entries: body.entries || [], error: null }))
        .catch((err) => {
          if (err.name !== 'AbortError') setState((prev) => ({ ...prev, error: err.message }))
        })
    }
    load()
    const timer = setInterval(load, 5000)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [enabled])
  return state
}
