import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

// How long a pointer may be off the "i" and its cloud before the cloud goes:
// long enough to cross the gap between the two, short enough to feel like
// hover.
const LEAVE_MS = 120

/**
 * Put the cloud under the "i", its point on the "i", clear of both window
 * edges; over the "i" instead when there is no room under it, unless that
 * would put it under the sticky top bar. Written straight to the element's
 * style: a position is not state worth a render, and it follows every scroll.
 */
function place(button, cloud) {
  if (!button || !cloud) return
  const r = button.getBoundingClientRect()
  const viewWidth = document.documentElement.clientWidth || window.innerWidth
  const viewHeight = window.innerHeight
  const floor = document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0
  const margin = 8
  const width = cloud.offsetWidth
  const height = cloud.offsetHeight
  const middle = r.left + r.width / 2
  // The point is 10px wide and drawn 18px in from the cloud's left edge.
  const left = Math.max(margin, Math.min(middle - 23, viewWidth - width - margin))
  let top = r.bottom + 10
  let above = false
  if (top + height > viewHeight - margin && r.top - 10 - height >= floor + margin) {
    top = r.top - 10 - height
    above = true
  }
  top = Math.max(top, floor + margin)
  cloud.style.left = `${Math.round(left)}px`
  cloud.style.top = `${Math.round(top)}px`
  cloud.style.setProperty('--arrow-x', `${Math.round(Math.max(8, Math.min(middle - left - 5, width - 18)))}px`)
  cloud.classList.toggle('is-above', above)
}

/**
 * A section's explanatory note, behind a small "i" after its title.
 *
 * Hovering the "i" shows the note in a cloud, and so does focusing it from
 * the keyboard; a press pins it open and a second press closes it, which is
 * what a tap on a phone does - there is nothing to hover there. Escape and a
 * press anywhere else close it.
 *
 * The note is in the page twice, for two readers: `hidden` next to the
 * button, which is what the button's aria-describedby points at - a screen
 * reader reads it when the "i" is reached, whether or not the cloud is up -
 * and in the cloud, for the eye, marked aria-hidden so it is not read twice.
 * The cloud is rendered into <body> and fixed (see fleet.css .info-cloud).
 *
 * @param label  the button's name, "About <the section>"
 */
export default function InfoTip({ label, children }) {
  // null, or why it is open: 'hover' | 'focus' | 'press'. A hover closes
  // when the pointer leaves, a focus when it moves on, a press only when
  // asked to.
  const [open, setOpen] = useState(null)
  const id = useId()
  const noteId = `${id}note`
  const buttonRef = useRef(null)
  const cloudRef = useRef(null)
  const leaveTimer = useRef(null)
  // The next focus comes from a press, which the click then answers - so
  // it does not also open the cloud as a keyboard focus would.
  const pressing = useRef(false)

  useLayoutEffect(() => {
    if (!open) return undefined
    const ac = new AbortController()
    const { signal } = ac
    const follow = () => place(buttonRef.current, cloudRef.current)
    follow()
    window.addEventListener('scroll', follow, { signal, capture: true, passive: true })
    window.addEventListener('resize', follow, { signal })
    document.addEventListener(
      'mousedown',
      (e) => {
        if (!buttonRef.current?.contains(e.target) && !cloudRef.current?.contains(e.target)) setOpen(null)
      },
      { signal }
    )
    document.addEventListener('keydown', (e) => e.key === 'Escape' && setOpen(null), { signal })
    return () => ac.abort()
  }, [open])

  useEffect(() => () => clearTimeout(leaveTimer.current), [])

  const enter = (e) => {
    if (e.pointerType !== 'mouse') return
    clearTimeout(leaveTimer.current)
    setOpen((was) => was || 'hover')
  }
  const leave = (e) => {
    if (e.pointerType !== 'mouse') return
    clearTimeout(leaveTimer.current)
    leaveTimer.current = setTimeout(() => setOpen((was) => (was === 'hover' ? null : was)), LEAVE_MS)
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="info-tip"
        aria-label={label}
        aria-describedby={noteId}
        data-open={open ? 'yes' : undefined}
        onPointerEnter={enter}
        onPointerLeave={leave}
        onPointerDown={() => {
          pressing.current = true
        }}
        onFocus={() => {
          if (!pressing.current) setOpen((was) => was || 'focus')
        }}
        onBlur={() => {
          pressing.current = false
          setOpen((was) => (was === 'hover' ? was : null))
        }}
        onClick={() => {
          pressing.current = false
          setOpen((was) => (was === 'press' ? null : 'press'))
        }}
      >
        i
      </button>
      <span id={noteId} hidden>
        {children}
      </span>
      {open &&
        createPortal(
          <div ref={cloudRef} className="info-cloud" aria-hidden="true" onPointerEnter={enter} onPointerLeave={leave}>
            {children}
          </div>,
          document.body
        )}
    </>
  )
}
