import { useEffect, useRef, useState } from 'react'
import useAuth from '../hooks/useAuth'
import { BoltIcon, EyeIcon } from './Icons'
import '../signin.css'

/**
 * The whole page for a signed-out visitor when the server protects reads
 * (UNIDASH_PROTECT_READS): nothing about the fleet, just a way in.
 *
 * Without it such a visitor got the full dashboard with every panel empty -
 * zero counts, controls that did nothing, and "No servers yet - use Add
 * server", which read as an empty fleet rather than a locked one.
 *
 * Deliberately not a login card. The page is a monitoring screen with its
 * question unanswered: a query whose result is "?", a scrape trace running
 * underneath at Prometheus' 15-second rhythm, and the sign-in written as one
 * sentence with the fields inside it. The trace is decoration - it is drawn
 * from nothing, and says nothing about any real machine.
 *
 * Nothing is stored here. The backend answers with an HttpOnly cookie, and
 * the password lives in this component's state only while the request runs.
 * On success useAuth refreshes the session and AuthGate swaps this page for
 * the dashboard.
 *
 * `onIntent` is called when somebody starts filling the form in: the moment
 * to start fetching what they are about to be shown (App.jsx).
 */
export default function SignInPage({ onIntent }) {
  const { signIn, degraded } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const userRef = useRef(null)
  const goRef = useRef(null)
  const canvasRef = useRef(null)

  // The browser filled in a saved password. The field it filled keeps the
  // focus we gave it, and that is where the browser hangs its saved-password
  // popup - which swallows the next click, so the first press of the button
  // did nothing. Move focus to the button instead: Enter signs in, and so
  // does a single click. Detected through a CSS animation that only the
  // autofill state starts (signin.css), the one signal a page gets.
  //
  // Only for the browser filling in on its own, before anyone touches the
  // page. Hovering or arrowing through the suggestion list previews each entry
  // in that same autofill state, and moving focus then closed the list before
  // an entry could be picked.
  const touchedRef = useRef(false)
  const onAutofill = (e) => {
    if (
      e.animationName === 'signin-autofill' &&
      !touchedRef.current &&
      document.activeElement !== goRef.current
    ) {
      goRef.current?.focus()
    }
  }

  useEffect(() => {
    userRef.current?.focus()
    const touched = () => {
      touchedRef.current = true
    }
    const controller = new AbortController()
    for (const type of ['pointerdown', 'keydown']) {
      document.addEventListener(type, touched, { capture: true, signal: controller.signal })
    }
    return () => controller.abort()
  }, [])

  useEffect(() => drawTrace(canvasRef.current), [])

  const submit = async (e) => {
    e.preventDefault()
    // Read the fields themselves, not React's copy of them. A browser that
    // autofills a saved password shows it but keeps it from the page until
    // the person interacts - so state is still empty while the fields look
    // full. The click on the button is that interaction, and by the time
    // this runs the values are there.
    const fields = e.currentTarget.elements
    const name = (fields.namedItem('username')?.value ?? username).trim()
    const secret = fields.namedItem('password')?.value ?? password
    if (!name || !secret) {
      setError('Enter your username and password.')
      return
    }
    setUsername(name)
    setBusy(true)
    setError(null)
    try {
      await signIn(name, secret)
    } catch (err) {
      // The backend deliberately does not say which half was wrong, and
      // this does not embellish it.
      setError(err.message)
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="signin-page">
      <header className="signin-top">
        <span className="brand-mark">
          <BoltIcon />
        </span>
        <span className="signin-wordmark">UniDash</span>
      </header>

      <section className="signin-core" aria-labelledby="signin-title">
        <h1 id="signin-title" className="visually-hidden">
          Sign in to UniDash
        </h1>

        <p className="signin-query" aria-hidden="true">
          <span className="q-metric">up</span>
          <span className="q-brace">{'{'}</span>
          <span className="q-label">fleet</span>=<span className="q-value">&quot;crimson&quot;</span>
          <span className="q-brace">{'}'}</span>
          <span className="q-arrow">→</span>
          <span className="q-unknown">?</span>
          <span className="q-hint">sign in to find out</span>
        </p>

        <form className="signin-sentence" onSubmit={submit} onInput={onIntent} noValidate>
          <span className="s-line">
            <label htmlFor="signin-username">I&apos;m</label>
            <input
              id="signin-username"
              name="username"
              ref={userRef}
              className="s-field s-field--user"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="firstname.lastname"
              // A fixed width. It used to grow with the value, and autofilled
              // values only reach the page on the first mouse-down - so that
              // press widened the fields, pushed the button sideways, and the
              // click landed beside it.
              size={12}
              onAnimationStart={onAutofill}
              required
            />
          </span>
          <span className="s-line">
            <label htmlFor="signin-password">and my password is</label>
            {/* The eye sits inside the field, as Edge's does, so the sign-in
                button keeps its place right after the password. */}
            <span className="s-pass">
              <input
                id="signin-password"
                name="password"
                className="s-field s-field--pass"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                placeholder="••••••"
                size={10}
                onAnimationStart={onAutofill}
                required
              />
              <button
                type="button"
                className="s-reveal"
                onClick={() => setShowPassword((shown) => !shown)}
                aria-pressed={showPassword}
                aria-controls="signin-password"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                title={showPassword ? 'Hide password' : 'Show password'}
              >
                <EyeIcon open={showPassword} />
              </button>
            </span>
            {/* Never disabled for empty-looking fields: see submit(). */}
            <button type="submit" className="s-go" disabled={busy} aria-label="Sign in" ref={goRef}>
              <span className="s-go-text">{busy ? 'checking' : 'sign in'}</span>
              <span className="s-go-arrow" aria-hidden="true">
                →
              </span>
            </button>
          </span>
        </form>

        <div className="signin-status" aria-live="polite">
          {error && (
            <p className="s-error" role="alert">
              <span className="s-code">refused</span>
              {error}
            </p>
          )}
          {degraded && !error && (
            <p className="s-note">
              <span className="s-code">read-only</span>
              The account database is unavailable. Existing accounts can still sign in.
            </p>
          )}
        </div>
      </section>

      <canvas className="signin-trace" ref={canvasRef} aria-hidden="true" />

      <footer className="signin-fine">
        <span>No account? An administrator creates them.</span>
        <span>Your username is not your email address.</span>
      </footer>
    </main>
  )
}

/**
 * The scrape trace behind the sentence. A flat baseline with a heartbeat
 * every 15 seconds of "time", scrolling left, tick marks in scrape steps.
 * Returns a cleanup for the effect. Static under prefers-reduced-motion, and
 * paused while the tab is hidden.
 */
function drawTrace(canvas) {
  if (!canvas) return undefined
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined

  const css = getComputedStyle(document.documentElement)
  const token = (name, fallback) => css.getPropertyValue(name).trim() || fallback
  const ok = token('--ok', '#4ade80')
  const info = token('--info', '#7dd3fc')
  const accent = token('--accent', '#a78bfa')
  const faint = token('--text-faint', '#a0abd6')

  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  const PX_PER_SECOND = 22
  const STEP = 15 // seconds between scrapes - Prometheus' default interval
  let frame = 0
  let width = 0
  let height = 0
  let dpr = 1

  const resize = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 2)
    width = canvas.clientWidth
    height = canvas.clientHeight
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  // A single beat, as a function of seconds since the last scrape.
  const beat = (s) => {
    if (s < 0.25) return -s * 4 * 0.18
    if (s < 0.55) return -0.18 + ((s - 0.25) / 0.3) * 1.18
    if (s < 0.9) return 1 - ((s - 0.55) / 0.35) * 1.45
    if (s < 1.4) return -0.45 + ((s - 0.9) / 0.5) * 0.45
    return 0
  }

  const paint = (now) => {
    const t = now / 1000
    ctx.clearRect(0, 0, width, height)
    const base = height * 0.52
    const amp = Math.min(62, height * 0.3)

    // Scrape ticks: a faint mark every 15 s, labelled relative to "now".
    ctx.font = '11px ui-monospace, Cascadia Code, Consolas, monospace'
    ctx.textAlign = 'center'
    ctx.fillStyle = faint
    const nowX = width * 0.82
    for (let k = 0; ; k++) {
      const x = nowX - k * STEP * PX_PER_SECOND - ((t % STEP) * PX_PER_SECOND)
      if (x < -40) break
      ctx.globalAlpha = 0.16
      ctx.fillRect(Math.round(x), base - amp * 1.6, 1, amp * 2.4)
      ctx.globalAlpha = 0.42
      const ago = Math.round(k * STEP + (t % STEP))
      ctx.fillText(ago === 0 ? 'now' : `-${ago}s`, x, base + amp * 1.25)
    }

    // The trace itself.
    const grad = ctx.createLinearGradient(0, 0, width, 0)
    grad.addColorStop(0, accent)
    grad.addColorStop(0.55, info)
    grad.addColorStop(1, ok)
    ctx.globalAlpha = 0.55
    ctx.strokeStyle = grad
    ctx.lineWidth = 1.6
    ctx.beginPath()
    for (let x = 0; x <= nowX; x += 2) {
      const secondsAgo = (nowX - x) / PX_PER_SECOND
      const since = (((t - secondsAgo) % STEP) + STEP) % STEP
      const y = base - beat(since) * amp
      if (x === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()

    // The live end of the trace.
    const since = ((t % STEP) + STEP) % STEP
    ctx.globalAlpha = 1
    ctx.fillStyle = ok
    ctx.beginPath()
    ctx.arc(nowX, base - beat(since) * amp, 3.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.globalAlpha = 1
  }

  const loop = (now) => {
    paint(now)
    frame = requestAnimationFrame(loop)
  }
  const start = () => {
    cancelAnimationFrame(frame)
    if (still) paint(performance.now())
    else frame = requestAnimationFrame(loop)
  }
  const onVisibility = () => {
    if (document.hidden) cancelAnimationFrame(frame)
    else start()
  }
  const onResize = () => {
    resize()
    if (still) paint(performance.now())
  }

  resize()
  start()
  window.addEventListener('resize', onResize)
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    cancelAnimationFrame(frame)
    window.removeEventListener('resize', onResize)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}
