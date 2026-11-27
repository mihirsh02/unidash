import { lazy, Suspense } from 'react'
import DialogLoading from './DialogLoading'

// Every dialog is loaded on demand: each is a few kilobytes, most sessions
// open none of them, and code fetched and never run is exactly what a
// page-weight audit counts against the page.
const AddServerDialog = lazy(() => import('./AddServerDialog'))
const LoginDialog = lazy(() => import('./LoginDialog'))
const ChangePasswordDialog = lazy(() => import('./ChangePasswordDialog'))
const DomainsDialog = lazy(() => import('./DomainsDialog'))
const UsersDialog = lazy(() => import('./UsersDialog'))
const SetupDialog = lazy(() => import('./SetupDialog'))
const ScanDialog = lazy(() => import('./ScanDialog'))
const EnrolmentCodesDialog = lazy(() => import('./EnrolmentCodesDialog'))
const CommandPalette = lazy(() => import('./CommandPalette'))
const ShortcutsDialog = lazy(() => import('./ShortcutsDialog'))

/**
 * The dialogs the shell can open, mounted over the page.
 *
 * `open` says which are showing; `close(name)` shuts one. Each is wrapped in
 * its own Suspense so one dialog's chunk arriving does not hold up another,
 * and so the placeholder is a dialog-shaped skeleton rather than a blank page.
 *
 * Setup is the exception to "the shell decides": it is drawn whenever the
 * backend says no account exists yet, over everything, with no way to dismiss
 * it - nothing else on the page can be used until an account exists.
 */
export default function AppDialogs({
  open,
  close,
  setupRequired,
  domains,
  live,
  currentUser,
  onAdded,
  onScanAdded,
  onDomainsChanged,
  // The command palette's list and what choosing from it does - see
  // CommandPalette. Only read while it is open.
  palette = null,
}) {
  return (
    <>
      {open.adding && (
        <Suspense fallback={<DialogLoading />}>
          {/* `adding` is 'network' when the network side's Add device
              opened it, which starts the form on a network device. */}
          <AddServerDialog
            onClose={() => close('adding')}
            onAdded={onAdded}
            domains={domains}
            initialOs={open.adding === 'network' ? 'network' : undefined}
          />
        </Suspense>
      )}

      {open.scanning && (
        <Suspense fallback={<DialogLoading />}>
          <ScanDialog
            fleet={live}
            onClose={() => close('scanning')}
            // Servers added from a scan re-read the inventory; the dialog
            // stays open so more can be added or the result reviewed.
            onAdded={onScanAdded}
          />
        </Suspense>
      )}

      {open.enrolling && (
        <Suspense fallback={<DialogLoading />}>
          <EnrolmentCodesDialog onClose={() => close('enrolling')} />
        </Suspense>
      )}

      {setupRequired && (
        <Suspense fallback={<DialogLoading />}>
          <SetupDialog />
        </Suspense>
      )}

      {open.managingUsers && (
        <Suspense fallback={<DialogLoading />}>
          <UsersDialog
            domains={domains}
            currentUser={currentUser}
            onClose={() => close('managingUsers')}
          />
        </Suspense>
      )}

      {open.managingDomains && (
        <Suspense fallback={<DialogLoading />}>
          <DomainsDialog
            domains={domains}
            fleet={live}
            onClose={() => close('managingDomains')}
            onChanged={onDomainsChanged}
          />
        </Suspense>
      )}

      {open.signingIn && (
        <Suspense fallback={<DialogLoading />}>
          <LoginDialog onClose={() => close('signingIn')} onSignedIn={() => close('signingIn')} />
        </Suspense>
      )}

      {open.palette && palette && (
        <Suspense fallback={<DialogLoading />}>
          <CommandPalette {...palette} onClose={() => close('palette')} />
        </Suspense>
      )}

      {open.shortcuts && (
        <Suspense fallback={<DialogLoading />}>
          <ShortcutsDialog onClose={() => close('shortcuts')} />
        </Suspense>
      )}

      {open.changingPassword && (
        <Suspense fallback={<DialogLoading />}>
          <ChangePasswordDialog onClose={() => close('changingPassword')} />
        </Suspense>
      )}
    </>
  )
}
