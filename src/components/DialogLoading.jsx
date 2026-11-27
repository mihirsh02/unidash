import { createPortal } from 'react-dom'

/**
 * What a dialog's Suspense boundary shows while its chunk is on its way.
 *
 * The dialogs are lazy and not prefetched (App.jsx says why), so the first
 * click on "Add server" or "Sign in" in a session has a real wait behind it -
 * short on a LAN, a second or two over a slow link. With `fallback={null}`
 * that wait was invisible: the click appeared to do nothing, and a second
 * click was the natural reaction. The same backdrop the dialog itself uses
 * dims the page at once, so the click is seen to have landed, and the dialog
 * then replaces this in place with no second darkening.
 *
 * Deliberately no close button: there is nothing to close yet, and the chunk
 * arrives before anyone could reach for one. A chunk that fails to load goes
 * through the error boundary instead.
 *
 * Rendered into document.body, as Modal is and for Modal's reason: opened
 * from the server page (Maintenance), the placeholder was otherwise fixed to
 * that page's box rather than the window - dimming the content column only,
 * with "Loading…" half a page below the screen.
 */
export default function DialogLoading() {
  return createPortal(
    <div className="modal-backdrop" aria-busy="true">
      <div className="modal modal--narrow dialog-loading" role="status" aria-live="polite">
        <span className="dialog-loading-dot" aria-hidden="true" />
        Loading…
      </div>
    </div>,
    document.body
  )
}
