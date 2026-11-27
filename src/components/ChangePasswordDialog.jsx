import { useEffect, useRef, useState } from 'react'
import { changePassword } from '../lib/auth'
import useAuth from '../hooks/useAuth'
import { isAcceptable, problems } from '../lib/password'
import PasswordField from './PasswordField'
import Modal from './Modal'

/**
 * Change your own password, proving you know the current one.
 *
 * Holding a session is not enough: a session is what an unattended browser
 * leaves lying around, and the point of a password change is that whoever
 * makes it knows the password. The confirm field is checked here rather than
 * sent — the server has no business knowing you typed it twice.
 */
export default function ChangePasswordDialog({ onClose }) {
  const { user, passwordChangedAt, refresh } = useAuth()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [done, setDone] = useState(false)

  const firstRef = useRef(null)
  useEffect(() => {
    firstRef.current?.focus()
  }, [])

  // Absent means this account has never changed its password - it still has
  // the one it was created with - and there is nothing truthful to show for
  // that, so nothing is shown. A line reading "never" would be a nudge, and
  // this dialog is already the place where the nudge is acted on.
  const lastChanged = passwordChangedAt ? new Date(passwordChangedAt) : null
  const lastChangedLabel =
    lastChanged && !Number.isNaN(lastChanged.getTime())
      ? lastChanged.toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' })
      : null

  const mismatch = confirm.length > 0 && next !== confirm
  // The field lists what is missing; this only decides whether Change is live.
  const weak = next.length > 0 && !isAcceptable(next)
  const ready = current && isAcceptable(next) && next === confirm && !busy

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await changePassword(current, next)
      // The server issues a fresh cookie for this browser and invalidates the
      // rest; re-reading the session confirms we are still signed in here.
      await refresh()
      setDone(true)
    } catch (err) {
      setError(err.message)
      setCurrent('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Change password" titleId="password-title" className="modal--narrow" onClose={onClose}>
      {done ? (
        <div className="modal-body">
          <p className="field-hint">
            Password changed for <strong>{user}</strong>. Any other browser that was signed in has
            been signed out; this one stays signed in.
          </p>
          <div className="modal-actions">
            <button type="button" className="primary-btn" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <form className="modal-body" onSubmit={submit}>
          {lastChangedLabel && (
            <p className="field-hint password-age">
              Last changed <strong>{lastChangedLabel}</strong>.
            </p>
          )}
          <label className="field">
            <span className="field-label">Current password</span>
            <input name="current-password"
              ref={firstRef}
              type="password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              autoComplete="current-password"
              required
            />
          </label>

          <PasswordField label="New password" value={next} onChange={setNext} />

          <label className="field">
            <span className="field-label">Confirm new password</span>
            <input name="confirm-password"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              required
            />
            {mismatch && <span className="field-hint field-hint--warn">Does not match.</span>}
            {weak && !mismatch && (
              <span className="field-hint field-hint--warn">
                {problems(next)[0]}.
              </span>
            )}
          </label>

          {error && <div className="panel-error modal-error">{error}</div>}

          <div className="modal-actions">
            <button type="button" className="ghost-btn" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="primary-btn" disabled={!ready}>
              {busy ? 'Changing…' : 'Change password'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}
