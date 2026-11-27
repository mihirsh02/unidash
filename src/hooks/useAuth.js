import { createContext, createElement, useCallback, useContext, useEffect, useState } from 'react'
import { fetchSession, login as apiLogin, logout as apiLogout } from '../lib/auth'
import { ANONYMOUS, accessOf, sameSession, sessionAfterFailure, sessionFromResponse } from '../lib/session'
import { UNAUTHORIZED_EVENT } from '../lib/unauthorized'

/**
 * Session state for the dashboard.
 *
 * Four states matter, and conflating any two of them produces a confusing UI:
 *
 *   not required, open    the backend has no users and explicitly allows
 *                         anonymous writes (`writes_open`); everything is
 *                         writable and no sign-in is offered (a local checkout)
 *   not required, closed  no users, but writes are not opened either: reads
 *                         only, and nothing to sign in to. The write controls
 *                         stay hidden rather than 401 on every click.
 *   required, signed out  reads work, writes are refused; offer a sign-in
 *   required, signed in   everything works; offer a sign-out
 *
 * `canWrite` collapses those into the one question the buttons actually ask.
 * `apiUnreachable` is the fifth, degenerate case: the session could not be
 * asked at all. The last answer is kept, read-only, and the question is asked
 * again until the API is back - see lib/session.js.
 */
const AuthContext = createContext({
  ...ANONYMOUS,
  loading: false,
  canWrite: true,
  isAdmin: true,
  // The super admin is the servers side's admin too (lib/session.js).
  adminsServers: true,
  isSideAdmin: false,
  isViewer: false,
})

// The backend ends a session 10 minutes after its last request that renewed
// it. The page is never quiet - every panel polls through the API on the
// refresh clock - so those polls are marked as background (lib/background.js)
// and the API answers them without renewing anything. That is what makes the
// idle timeout meaningful, and it also means a person clicking around would be
// signed out mid-task unless the browser says "still here": the keepalive
// below, sent unmarked, and only after real use. These are deliberately real
// interactions: a mouse crossing the window is not use, a click or a
// keystroke is.
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart']

// Far below the 10 minute window, so a session cannot lapse between pings.
const KEEPALIVE_MS = 60_000

// While the API is not answering, how often to ask again. Focus and the tab
// coming back into view ask at once as well.
const RETRY_MS = 15_000

// The fewest milliseconds between two session re-checks prompted by 401s.
const UNAUTHORIZED_RECHECK_MS = 5_000

/**
 * Ask the backend who we are.
 *
 * Deliberately free of setState so it can be called from an effect without
 * updating state synchronously — the caller decides whether the answer is
 * still wanted, the same discipline useFetch follows in usePrometheus.js.
 * Resolves to a function of the previous state, because what a failure
 * leaves behind depends on what was known before it; null for an abort.
 */
async function loadSession(signal, { background = false } = {}) {
  try {
    const next = sessionFromResponse(await fetchSession(signal, { background }))
    return keepIfSame(() => next)
  } catch (err) {
    if (err.name === 'AbortError') return null
    return keepIfSame((prev) => sessionAfterFailure(prev, err.message))
  }
}

/**
 * An update that hands back the previous state itself when the new one says
 * the same (lib/session.js sameSession), so React bails out of the render: a
 * re-check that learnt nothing new changes nothing on the page.
 */
function keepIfSame(update) {
  return (prev) => {
    const next = update(prev)
    return sameSession(prev, next) ? prev : next
  }
}

export function AuthProvider({ children }) {
  const [state, setState] = useState(ANONYMOUS)

  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    loadSession(controller.signal).then((update) => {
      if (alive && update) setState(update)
    })
    return () => {
      alive = false
      controller.abort()
    }
  }, [])

  const refresh = useCallback(async () => {
    const update = await loadSession()
    if (update) setState(update)
  }, [])

  // The same question asked without renewing the answer: for the re-checks a
  // timer or a failed poll sends. Were these unmarked, a page left alone with
  // the API briefly down, or one whose polls were being refused, would renew
  // its own session every few seconds and never time out.
  const recheck = useCallback(async () => {
    const update = await loadSession(undefined, { background: true })
    if (update) setState(update)
  }, [])

  // Renew while the tab is being used, and re-check when it regains focus:
  // coming back to a tab left open over lunch should show the truth rather
  // than a signed-in shell whose next write 401s.
  useEffect(() => {
    if (!state.authenticated) return undefined

    let used = false
    const mark = () => {
      used = true
    }
    ACTIVITY_EVENTS.forEach((event) => window.addEventListener(event, mark, { passive: true }))

    const ping = setInterval(() => {
      if (!used) return
      used = false
      refresh()
    }, KEEPALIVE_MS)

    const onFocus = () => refresh()
    window.addEventListener('focus', onFocus)

    return () => {
      clearInterval(ping)
      window.removeEventListener('focus', onFocus)
      ACTIVITY_EVENTS.forEach((event) => window.removeEventListener(event, mark))
    }
  }, [state.authenticated, refresh])

  // A poll came back 401 while this page thinks it is signed in: the session
  // ended without anyone touching the page (see lib/unauthorized.js). Ask
  // again, and let the answer swap the page to the sign-in screen. Throttled:
  // one tick of the clock can bring a dozen 401s, and one question answers
  // them all.
  useEffect(() => {
    if (!state.authenticated) return undefined
    let last = 0
    const onUnauthorized = () => {
      const now = Date.now()
      if (now - last < UNAUTHORIZED_RECHECK_MS) return
      last = now
      recheck()
    }
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
  }, [state.authenticated, recheck])

  // While the API is not answering, keep asking - on a timer, and whenever
  // the tab gets focus or comes back into view - until it does. Nothing else
  // would: a signed-out page has no keepalive, and a signed-in one only pings
  // after somebody has used it.
  useEffect(() => {
    if (!state.apiUnreachable) return undefined
    // The timer only asks (recheck); coming back to the tab is somebody
    // using it, and may renew (refresh).
    const retry = setInterval(() => {
      if (!document.hidden) recheck()
    }, RETRY_MS)
    const onBack = () => {
      if (!document.hidden) refresh()
    }
    window.addEventListener('focus', onBack)
    document.addEventListener('visibilitychange', onBack)
    return () => {
      clearInterval(retry)
      window.removeEventListener('focus', onBack)
      document.removeEventListener('visibilitychange', onBack)
    }
  }, [state.apiUnreachable, refresh, recheck])

  const signIn = useCallback(
    async (username, password) => {
      await apiLogin(username, password)
      await refresh()
    },
    [refresh]
  )

  const signOut = useCallback(async () => {
    await apiLogout()
    await refresh()
  }, [refresh])

  const value = {
    ...state,
    // canWrite, isAdmin, isSideAdmin, adminsServers, isDomainAdmin,
    // holdsAllDomains, managesAccounts, isViewer. Worked out
    // in lib/session.js, where the rule that a failure never grants anything
    // can be tested.
    ...accessOf(state),
    signIn,
    signOut,
    refresh,
  }

  // createElement rather than JSX: keeping this module JSX-free means the hook
  // and the provider can live together, which is how usePrometheus.js pairs
  // RefreshProvider with useRefresh.
  return createElement(AuthContext.Provider, { value }, children)
}

export default function useAuth() {
  return useContext(AuthContext)
}
