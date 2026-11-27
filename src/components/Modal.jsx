import { useRef } from 'react'
import { createPortal } from 'react-dom'
import useDialog from '../hooks/useDialog'
import { XIcon } from './Icons'

/**
 * The frame every modal dialog shares: the backdrop (a press on it closes),
 * the dialog element with its focus trap (hooks/useDialog.js), and the head
 * with the title and a close button. The body is the caller's.
 *
 * Without `onClose` the dialog cannot be dismissed at all - no close button,
 * no backdrop press, no Escape. That is the first-run SetupDialog, which has
 * nothing to go back to.
 *
 * Rendered into document.body, not where the caller sits. The backdrop is
 * position: fixed, and fixed means "fixed to the viewport" only while no
 * ancestor has a transform, a filter, a backdrop-filter or layout
 * containment - and the page is full of them: the server page's container
 * query and its entry transform, every board panel's glass blur. A dialog
 * opened from inside one (Maintenance, Silence, Acknowledge) was centred in
 * that box instead of the screen - on a long server page, a screen's height
 * below the button that opened it. React events and context still follow the
 * component tree through a portal, so nothing else changes.
 */
export default function Modal({ title, titleId, className, backdropClassName, onClose, children }) {
  const ref = useRef(null)
  useDialog(ref, onClose)
  return createPortal(
    <div
      className={backdropClassName ? `modal-backdrop ${backdropClassName}` : 'modal-backdrop'}
      onMouseDown={onClose ? (e) => e.target === e.currentTarget && onClose() : undefined}
    >
      <div
        className={className ? `modal ${className}` : 'modal'}
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          {onClose && (
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
              <XIcon />
            </button>
          )}
        </div>
        {children}
      </div>
    </div>,
    document.body
  )
}
