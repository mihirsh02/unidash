import { useEffect, useRef, useState } from 'react'
import useAuth from '../hooks/useAuth'
import Modal from './Modal'

/**
 * Sign in to change the inventory.
 *
 * Only reached when the backend has users configured, so it never appears on a
 * local checkout. Nothing is stored here: the backend answers with an HttpOnly
 * cookie, so the password lives in this component's state for exactly as long
 * as the request takes.
 */
export default function LoginDialog({ onClose, onSignedIn }) {
  const { signIn } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const userRef = useRef(null)
  useEffect(() => {
    userRef.current?.focus()
  }, [])

  const submit = async (e) => {
    e.preventDefault()
    // The fields themselves, not state: an autofilled password is withheld
    // from the page until the person interacts, and pressing the button is
    // that interaction. See SignInPage.
    const fields = e.currentTarget.elements
    const name = (fields.namedItem('username')?.value ?? username).trim()
    const secret = fields.namedItem('password')?.value ?? password
    if (!name || !secret) {
      setError('Enter your username and password.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await signIn(name, secret)
      onSignedIn?.()
    } catch (err) {
      // The backend deliberately does not say which half was wrong, and this
      // does not embellish it.
      setError(err.message)
      setPassword('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Sign in" titleId="login-title" className="modal--narrow" onClose={onClose}>
      <form className="modal-body" onSubmit={submit}>
        <label className="field">
          <span className="field-label">Username</span>
          <input
            name="username"
            ref={userRef}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
          />
        </label>

        <label className="field">
          <span className="field-label">Password</span>
          <input
            name="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
          <span className="field-hint">
            Needed only to add or remove servers — viewing the dashboard does not require an
            account.
          </span>
        </label>

        {error && <div className="panel-error modal-error">{error}</div>}

        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary-btn"
            disabled={busy}
          >
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
