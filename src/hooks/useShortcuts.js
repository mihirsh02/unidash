import { useCallback, useEffect, useRef, useState } from 'react'
import { SEARCH_ID, isTyping, resolveKey } from '../lib/shortcuts.js'
import { reveal } from '../lib/reveal.js'

/**
 * Is a modal dialog up, other than the command palette? Asked of the page
 * rather than of the shell's state, because not every dialog is the shell's:
 * the maintenance planner belongs to a server's page, an alert's silence form
 * to its row, a chart's Separate window to the chart. Every one of them says
 * aria-modal, so that is what is looked for.
 */
const otherDialogOpen = (doc) => Boolean(doc.querySelector('[aria-modal="true"]:not(.modal--palette)'))

/**
 * Active alerts, scrolled into view with focus on the panel itself, so a
 * screen reader is taken there too and the next Tab starts inside it. Not on
 * its first control: that is a writer's Silence button, and landing on an
 * action is not the same as arriving at a list. The tabindex that makes the
 * panel focusable is taken off again as focus leaves, so it does not become
 * a tab stop.
 */
function focusAlerts(doc) {
  const panel = doc.querySelector('[data-ud-key="alerts"]')
  if (!panel) return
  reveal(panel, doc.defaultView)
  panel.setAttribute('tabindex', '-1')
  panel.addEventListener('blur', () => panel.removeAttribute('tabindex'), { once: true })
  panel.focus({ preventScroll: true })
}

/**
 * The page's keyboard shortcuts (lib/shortcuts.js has the table and the
 * rules), heard once for the whole page.
 *
 * In the capture phase at the window, so this sees a key before the menu or
 * dialog it might belong to has acted on it: Escape is left alone while a
 * dialog is up or anything is expanded - it is theirs to close, and each
 * already does - and clears the search only when nothing else would take it.
 *
 * "/" and "g a" can be pressed from any page, and what they point at is only
 * on the overview; they go there first and act once it has rendered, which
 * is the effect below rather than a timer.
 *
 * @param view           the view on screen
 * @param showFleet      go to the overview
 * @param search         the fleet search's text, for Escape
 * @param onClearSearch  empty it
 * @param paletteOpen    whether the command palette is up
 * @param onPalette      open or close it (Ctrl+K toggles)
 * @param onHelp         open the shortcuts dialog
 * @param onSide         go to a side, 'network' or 'servers' ("g n", "g s"), or
 *                       null for an account held to one side
 * @returns {{ focusSearch, showAlerts }}  the same two moves, for the palette
 */
export default function useShortcuts({ view, showFleet, search, onClearSearch, paletteOpen, onPalette, onHelp, onSide = null }) {
  // Where focus should land once the overview is up, and a counter so the
  // same request twice ("/" pressed again) is still a new one.
  const [wanted, setWanted] = useState({ target: null, n: 0 })
  const handled = useRef(0)
  const go = useCallback(
    (target) => {
      showFleet()
      setWanted((w) => ({ target, n: w.n + 1 }))
    },
    [showFleet]
  )
  const focusSearch = useCallback(() => go('search'), [go])
  const showAlerts = useCallback(() => go('alerts'), [go])

  useEffect(() => {
    // Either side's overview: each has the search box and an alerts panel.
    if (!wanted.target || (view !== 'fleet' && view !== 'network') || handled.current === wanted.n) return
    handled.current = wanted.n
    if (wanted.target === 'search') {
      const input = document.getElementById(SEARCH_ID)
      input?.focus()
      input?.select?.()
    } else {
      focusAlerts(document)
    }
  }, [wanted, view])

  // The latest of everything the listener reads, so it is registered once.
  const latest = useRef(null)
  useEffect(() => {
    latest.current = { view, search, onClearSearch, paletteOpen, onPalette, onHelp, onSide, focusSearch, showFleet, showAlerts }
  })

  useEffect(() => {
    let pending = null
    const onKey = (event) => {
      const now = latest.current
      if (!now || event.defaultPrevented || event.isComposing) return
      const result = resolveKey(event, { pending, typing: isTyping(document.activeElement), now: Date.now() })
      pending = result.pending
      const { command } = result
      if (!command) return
      // Another dialog owns the keyboard while it is up - the palette too.
      if (otherDialogOpen(document)) return
      if (command === 'palette') {
        event.preventDefault()
        now.onPalette()
        return
      }
      // Inside the palette every other key is the palette's.
      if (now.paletteOpen) return
      if (command === 'escape') {
        if (document.querySelector('[aria-expanded="true"]')) return
        if ((now.view === 'fleet' || now.view === 'network') && now.search) now.onClearSearch()
        return
      }
      // Nothing to go to for an account held to one side: the keys are left
      // alone, as any key that means nothing here is.
      if ((command === 'network' || command === 'servers') && !now.onSide) return
      event.preventDefault()
      if (command === 'search') now.focusSearch()
      else if (command === 'network' || command === 'servers') now.onSide(command)
      else if (command === 'overview') now.showFleet()
      else if (command === 'alerts') now.showAlerts()
      else if (command === 'help') now.onHelp()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  return { focusSearch, showAlerts }
}
