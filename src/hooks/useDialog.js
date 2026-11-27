import { useEffect, useRef } from 'react'
import { FOCUSABLE } from '../lib/focusable'

/**
 * The keyboard behaviour every modal dialog owes a reader.
 *
 * Each dialog already closed on Escape - eight copies of the same effect - and
 * each moved focus to its first field when it opened. Neither of the other two
 * halves was there, and a browser audit found both:
 *
 *   * Tab walked straight out of the dialog and into the page behind it. From
 *     the Users dialog, twenty-five tabs landed on `.server-menu-button` in
 *     the rail - a control the reader cannot see, underneath a backdrop, while
 *     a modal is open. That is the thing "modal" is supposed to mean.
 *   * Closing left focus on `<body>`, so the next Tab started again from the
 *     top of the document rather than from the control that opened the dialog.
 *
 * Both are WCAG 2.4.3 (Focus Order), and neither is something axe-core can
 * see: it audits a snapshot of the DOM, and these are properties of what
 * happens when you press a key.
 *
 * components/Modal.jsx is the frame every dialog shares and calls this.
 *
 * @param ref      a ref on the dialog element itself, not the backdrop
 * @param onClose  called on Escape
 */
export default function useDialog(ref, onClose) {
  // `onClose` is read through a ref so the effect below does not depend on its
  // identity. Every caller passes an inline arrow - `onClose={() => setX(false)}`
  // - which is a new function on each render of the parent, and with it in the
  // dependency array the effect was torn down and rebuilt on every render.
  //
  // The teardown calls `opener.focus()`. So each re-render while a dialog was
  // open - the 15s poll is enough - threw focus out of the dialog and back
  // onto the button that opened it, behind the backdrop. That is what the
  // browser audit kept catching as "Tab escaped after 1"; the Tab was
  // incidental, a re-render happened to land between the keypress and the
  // check.
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  })

  useEffect(() => {
    // Whatever had focus when the dialog opened, so it can be given back. Read
    // once, on mount: by the time the cleanup runs the dialog is closing and
    // document.activeElement is already inside it.
    const opener = document.activeElement

    const focusable = () => {
      const root = ref.current
      if (!root) return []
      return [
        ...root.querySelectorAll(FOCUSABLE),
        // A control can be present and unreachable - hidden, or zero-sized
        // while its section is collapsed - and wrapping to one of those is
        // the same as losing focus.
      ].filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement)
    }

    const onKey = (event) => {
      if (event.key === 'Escape') {
        // SetupDialog passes no onClose on purpose: the first-run screen is
        // modal and has nothing to go back to, so it traps focus without
        // being dismissable.
        if (onCloseRef.current) onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return

      const items = focusable()
      if (items.length === 0) return
      const active = document.activeElement

      // Every Tab is answered here; the browser is never allowed to pick the
      // next element. Wrapping only at the two ends was not enough, and the
      // gap was visible: from the Add server dialog one Tab landed on the
      // sidebar's own Add server button - behind the backdrop, in a dialog
      // that is supposed to be modal - and only the NEXT Tab pulled it back.
      // One keypress is long enough to press Enter on it.
      //
      // The old version could not do better, because it left the move to the
      // browser and corrected afterwards. This computes the target instead,
      // so focus never leaves in the first place.
      const index = items.indexOf(active)
      let next
      if (index === -1) {
        // Focus is outside the dialog, or on something the filter above
        // rejected as unreachable. Either way, back to the start.
        next = items[0]
      } else if (event.shiftKey) {
        next = index === 0 ? items[items.length - 1] : items[index - 1]
      } else {
        next = index === items.length - 1 ? items[0] : items[index + 1]
      }
      event.preventDefault()
      next.focus()
    }

    // Second lock, and the one that actually holds. Computing the next target
    // on Tab is not sufficient on its own: focus can still arrive from outside
    // the keyboard path - a click that lands behind the backdrop, a control
    // that moves focus itself, or Chrome resolving a Tab in an order this
    // listener does not get to see first. `focusin` fires after every one of
    // them, whatever the cause, so this is the check that cannot be walked
    // around. It is what closes the one-keypress window in which the Add
    // server dialog let focus rest on the sidebar button behind it.
    const onFocusIn = (event) => {
      const root = ref.current
      if (!root || root.contains(event.target)) return
      const items = focusable()
      if (items.length) items[0].focus()
    }

    window.addEventListener('keydown', onKey)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('focusin', onFocusIn)
      // Give focus back to whatever opened this, if it is still on the page.
      // A dialog that renames or deletes the thing its opener described can
      // leave that button gone; falling through to nothing is better than
      // throwing on the way out.
      if (opener instanceof HTMLElement && document.contains(opener)) {
        opener.focus()
      }
    }
  }, [ref])
}
