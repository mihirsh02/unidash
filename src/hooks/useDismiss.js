import { useEffect, useRef } from 'react'

/**
 * Click-away and Escape, the two ways anyone expects a menu to close.
 *
 * While `open`, a press outside `rootRef`'s element closes it, and so does
 * Escape heard on `escapeOn` (document by default; null leaves Escape to the
 * caller). `onEscape` runs after an Escape closes it - to give focus back to
 * the button, say.
 *
 * @param setOpen  the menu's state setter; called with false
 */
export default function useDismiss(open, setOpen, rootRef, { escapeOn = document, onEscape } = {}) {
  // Read through a ref, so an inline callback does not re-subscribe the
  // listeners on every render.
  const onEscapeRef = useRef(onEscape)
  useEffect(() => {
    onEscapeRef.current = onEscape
  })

  useEffect(() => {
    if (!open) return undefined
    const ac = new AbortController()
    const { signal } = ac
    document.addEventListener(
      'mousedown',
      (e) => {
        if (!rootRef.current?.contains(e.target)) setOpen(false)
      },
      { signal }
    )
    escapeOn?.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Escape') return
        setOpen(false)
        onEscapeRef.current?.()
      },
      { signal }
    )
    return () => ac.abort()
  }, [open, setOpen, rootRef, escapeOn])
}
