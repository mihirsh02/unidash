import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import useDialog from '../hooks/useDialog'
import { STEPS, findTarget, placeCard, planSteps } from '../lib/tour'

// How long a step waits for its part of the page before it is skipped: a
// view the tour has just gone to draws in a frame or two, the server page's
// chunk can take a moment on a cold cache.
const WAIT_MS = 3000
const POLL_MS = 100
// The spotlight's margin round what it lights.
const PAD = 6

/**
 * Poll for `test()` to be true, then call `done(true)`; `done(false)` after
 * `ms`. Never synchronously: the first look is on the next tick, so what it
 * decides is always a later render's, not the effect's that asked.
 */
function waitFor(test, done, ms = WAIT_MS) {
  const started = Date.now()
  let timer = null
  const tick = () => {
    if (test()) return done(true)
    if (Date.now() - started >= ms) return done(false)
    timer = setTimeout(tick, POLL_MS)
    return undefined
  }
  timer = setTimeout(tick, 0)
  return () => clearTimeout(timer)
}

/**
 * The first-run tour (lib/tour.js has what it shows and when it starts).
 *
 * A welcome card first, on the first signed-in visit in this browser; then
 * each step lights one real part of the page and says what it is for, with
 * Skip, Back and Next and a count. A replay from the user menu or the
 * command palette starts at the first step.
 *
 * It goes where each step is - the overview for the first five, a server's
 * page for the action ball - and a step whose part of the page is not there
 * (no "what changed" today, the alerts panel hidden) is left out: the steps
 * on the overview are counted once it has drawn, so the count does not jump.
 *
 * A modal while it is up: the coach card is a dialog (hooks/useDialog.js
 * traps focus in it and hands focus back when it goes), a layer over the
 * page takes the presses meant for what is under it, and Escape skips.
 *
 * @param start     'welcome' on a first visit, 'steps' for a replay
 * @param view      the view on screen ('fleet', 'server', ...)
 * @param serverId  a server whose page can show the action ball, or null
 * @param onGo      (view, id) goes to that view
 * @param onClose   skipped or finished
 */
export default function Tour({ start = 'welcome', view, serverId = null, onGo, onClose, steps = STEPS }) {
  // Where the tour starts: the first step's page, the side the account is on.
  const home = steps[0]?.view || 'fleet'
  const [phase, setPhase] = useState(start === 'welcome' ? 'welcome' : 'planning')
  // Indexes into STEPS, once planned; `at` is the position in it.
  const [plan, setPlan] = useState(null)
  const [at, setAt] = useState(0)
  const [heading, setHeading] = useState(1)
  // The element the current step lights, once it is found.
  const [lit, setLit] = useState(null)
  const cardRef = useRef(null)
  const spotRef = useRef(null)

  useDialog(cardRef, onClose)

  const index = phase === 'step' && plan ? plan[at] : null
  // Read here, not as `plan.length` in the handlers below: the React
  // Compiler lifts a property read in a closure into the render as the
  // closure's memo key, and `plan` is null until the tour is planned - which
  // took the whole page down on the welcome card in the built bundle.
  const total = plan ? plan.length : 0
  const step = index == null ? null : steps[index]
  const target = lit && lit.index === index ? lit.el : null

  // Planning: on the overview, once it has drawn its first server (or had
  // the time to), every step there whose part of the page is present, and
  // the ball's when there is a server to show it on.
  useEffect(() => {
    if (phase !== 'planning') return undefined
    if (view !== home) onGo(home)
    return waitFor(
      () => Boolean(findTarget(steps[0])),
      () => {
        const next = planSteps(steps, { present: (s) => Boolean(findTarget(s)), hasServer: serverId != null })
        if (next.length === 0) {
          onClose()
          return
        }
        setPlan(next)
        setAt(0)
        setHeading(1)
        setPhase('step')
      }
    )
  }, [phase, view, home, steps, serverId, onGo, onClose])

  // A step: go to its view, then wait for its part of the page. One that
  // never appears - or whose view could not be gone to - is dropped, and the
  // tour carries on the way it was going.
  useEffect(() => {
    if (!step) return undefined
    if (step.view !== view) onGo(step.view, step.view === 'server' ? serverId : null)
    return waitFor(
      () => Boolean(findTarget(step)),
      (found) => {
        if (found) {
          const el = findTarget(step)
          el.scrollIntoView?.({ block: 'center', inline: 'nearest' })
          setLit({ index, el })
          return
        }
        const rest = (plan || []).filter((_, i) => i !== at)
        if (rest.length === 0 || (heading > 0 && at >= rest.length)) {
          onClose()
          return
        }
        setPlan(rest)
        setAt(heading > 0 ? at : Math.max(0, at - 1))
      }
    )
  }, [step, index, view, serverId, plan, at, heading, onGo, onClose])

  // The spotlight and the card follow the part they are about through
  // scrolling, a resize and the page's own refreshes. Written to the
  // elements' style directly: a position is not state worth a render.
  useLayoutEffect(() => {
    if (!target) return undefined
    const layout = () => {
      const spot = spotRef.current
      const card = cardRef.current
      if (!spot || !card || !target.isConnected) return
      const r = target.getBoundingClientRect()
      spot.style.left = `${Math.round(r.left - PAD)}px`
      spot.style.top = `${Math.round(r.top - PAD)}px`
      spot.style.width = `${Math.round(r.width + PAD * 2)}px`
      spot.style.height = `${Math.round(r.height + PAD * 2)}px`
      const bar = document.querySelector('.topbar')
      // The top bar is only in the way of something under it, not of a
      // part of the bar itself.
      const top = bar && !bar.contains(target) ? bar.getBoundingClientRect().bottom : 0
      const place = placeCard(
        { left: r.left - PAD, top: r.top - PAD, right: r.right + PAD, bottom: r.bottom + PAD },
        { width: card.offsetWidth, height: card.offsetHeight },
        { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight },
        { top }
      )
      card.style.left = `${Math.round(place.left)}px`
      card.style.top = `${Math.round(place.top)}px`
    }
    layout()
    const ac = new AbortController()
    window.addEventListener('scroll', layout, { signal: ac.signal, capture: true, passive: true })
    window.addEventListener('resize', layout, { signal: ac.signal })
    const timer = setInterval(layout, 500)
    return () => {
      ac.abort()
      clearInterval(timer)
    }
  }, [target])

  // Focus on the card's way forward whenever it changes what it says.
  useEffect(() => {
    cardRef.current?.querySelector('.primary-btn')?.focus()
  }, [phase, index, target])

  const move = (by) => {
    const next = at + by
    if (next >= total) {
      onClose()
      return
    }
    setHeading(by)
    setAt(Math.max(0, next))
  }

  const welcome = phase === 'welcome'
  const titleId = 'tour-title'
  const textId = 'tour-text'

  return createPortal(
    <div className="tour-layer">
      {/* Between steps the spotlight and the card stay where they were
          until the next part is found, rather than blinking to the middle;
          before the first is found they have no position yet, and fleet.css
          draws them as a plain dim and a centred card. */}
      {phase === 'step' ? (
        <div ref={spotRef} className="tour-spot" aria-hidden="true" />
      ) : (
        <div className="tour-dim" />
      )}
      <div
        ref={cardRef}
        className={`tour-card${welcome ? ' tour-card--welcome' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={textId}
      >
        {welcome ? (
          <>
            <h2 id={titleId}>Welcome to UniDash</h2>
            <p id={textId}>
              A one-minute tour of where things are: your servers, their alerts, and the few controls you will use
              every day.
            </p>
            <div className="tour-foot">
              <button type="button" className="primary-btn" onClick={() => setPhase('planning')}>
                Take the tour
              </button>
              <button type="button" className="link-btn tour-skip" onClick={onClose}>
                Not the first time? Skip.
              </button>
            </div>
          </>
        ) : step ? (
          <>
            <h2 id={titleId}>{step.title}</h2>
            <p id={textId}>{step.text}</p>
            <div className="tour-foot">
              <span className="tour-count">
                {at + 1} / {total}
              </span>
              <button type="button" className="link-btn tour-skip" onClick={onClose}>
                Skip
              </button>
              <button type="button" className="ghost-btn" onClick={() => move(-1)} disabled={at === 0}>
                Back
              </button>
              <button type="button" className="primary-btn" onClick={() => move(1)}>
                {at === total - 1 ? 'Done' : 'Next'}
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id={titleId}>Finding your way</h2>
            <p id={textId}>One moment…</p>
            <div className="tour-foot">
              <button type="button" className="link-btn tour-skip" onClick={onClose}>
                Skip
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  )
}
