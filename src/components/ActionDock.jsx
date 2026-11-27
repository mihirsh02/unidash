import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DockClose } from '../hooks/dockClose'
import useDismiss from '../hooks/useDismiss'
import { FOCUSABLE } from '../lib/focusable'
import { MoreIcon, XIcon } from './Icons'

/**
 * A page's actions behind one round button in the bottom right corner: the
 * server page's (ServerActions.jsx) and the overviews' (FleetActions.jsx).
 *
 * Rendered into document.body, like Modal and for the same reason: the pages
 * are containers (fleet.css `container: uddetail`) and their bodies fade in
 * on a transform, and either makes `position: fixed` mean "fixed to that box"
 * rather than to the window.
 *
 * The panel stays mounted while it is closed, hidden. That is what keeps an
 * export that is still building from being cancelled by closing the panel
 * (ExportButton aborts on unmount), and it is how the command palette still
 * finds an export by its `data-command` (lib/palette.js): `press` clicks the
 * hidden button. An export pressed that way opens the panel, so its
 * "Exporting… / Saved" is seen.
 *
 * @param label     names the button and the panel ("Server actions")
 * @param kind      a modifier class for the dock (`actions-dock--<kind>`)
 * @param children  the panel's groups; DockClose gives them `close`
 */
export default function ActionDock({ label, kind = null, children }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const panelRef = useRef(null)
  const ballRef = useRef(null)
  const panelId = useId()

  // Escape gives focus back to the button; a press elsewhere leaves it
  // wherever that press put it.
  useDismiss(open, setOpen, rootRef, { onEscape: () => ballRef.current?.focus() })

  // Into the panel as it opens, so the keyboard carries on from the button
  // into what it opened.
  useEffect(() => {
    if (open) panelRef.current?.querySelector(FOCUSABLE)?.focus()
  }, [open])

  const close = (refocus) => {
    setOpen(false)
    if (refocus) ballRef.current?.focus()
  }

  return createPortal(
    <div
      ref={rootRef}
      className={`actions-dock${kind ? ` actions-dock--${kind}` : ''}${open ? ' is-open' : ''}`}
      // Tabbing on out of the panel closes it, as a menu would; a press on
      // nothing focusable is useDismiss's.
      onBlur={(e) => {
        if (open && e.relatedTarget && !rootRef.current?.contains(e.relatedTarget)) close(false)
      }}
    >
      {/* A phone's sheet dims the page behind it; a press there closes it. */}
      <div className="actions-scrim" aria-hidden="true" onMouseDown={() => close(false)} />
      <section
        ref={panelRef}
        id={panelId}
        className="actions-panel"
        aria-label={label}
        hidden={!open}
        onClickCapture={(e) => {
          if (!open && e.target.closest?.('.export-btn')) setOpen(true)
        }}
      >
        <DockClose.Provider value={close}>{children}</DockClose.Provider>
      </section>

      <button
        ref={ballRef}
        type="button"
        className={`actions-ball${open ? ' is-open' : ''}`}
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        {open ? <XIcon /> : <MoreIcon />}
      </button>
    </div>,
    document.body
  )
}

/**
 * One group of a dock's panel ("Export", "This server"): a role="group"
 * named by the title drawn over it, so a screen reader entering it hears
 * which of the panel's groups this is.
 */
export function ActionGroup({ title, children }) {
  const id = useId()
  return (
    <div className="actions-group" role="group" aria-labelledby={id}>
      <span className="actions-group-title" id={id}>
        {title}
      </span>
      {children}
    </div>
  )
}
