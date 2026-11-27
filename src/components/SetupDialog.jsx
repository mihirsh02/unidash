import { useEffect, useRef, useState } from 'react'
import { createFirstAdmin } from '../lib/auth'
import useAuth from '../hooks/useAuth'
import { isAcceptable, problems } from '../lib/password'
import PasswordField from './PasswordField'
import Modal from './Modal'

/**
 * The one-time screen that creates the first admin.
 *
 * UniDash ships with no built-in username and no built-in password — there is
 * nothing to guess and nothing to forget to change. Instead, an install whose
 * account table is empty shows this, once. The server allows it on exactly
 * that condition, so the window closes the moment the first admin exists and
 * cannot be reopened: deleting your own account is refused, and so is
 * deleting the last admin.
 *
 * Not dismissable, and drawn over everything: there is nothing useful to do
 * on an install with no accounts, and a closable dialog would just leave
 * someone looking at a dashboard whose every control answers 401.
 */
export default function SetupDialog() {
  const { refresh } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const first = useRef(null)
  useEffect(() => {
    first.current?.focus()
  }, [])

  const weak = password.length > 0 && !isAcceptable(password)
  const mismatch = confirm.length > 0 && password !== confirm
  const ready = username.trim() && isAcceptable(password) && password === confirm && !busy

  async function submit(e) {
    e.preventDefault()
    if (!ready) return
    setBusy(true)
    setError(null)
    try {
      await createFirstAdmin(username.trim(), password)
      // The server signed us in as part of creating the account, so all that
      // is left is to pick the new session up.
      await refresh()
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <Modal title="Set up UniDash" titleId="setup-title" className="setup-modal" backdropClassName="setup-backdrop">
      <div className="modal-body">
        <p className="field-hint">
          This install has no accounts yet. Create the first administrator — they can see every
          server and add everyone else. This screen appears once and closes for good.
        </p>

        <form onSubmit={submit} className="setup-form">
          <label className="field">
            <span className="field-label">Username</span>
            <input
              ref={first}
              id="setup-username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              disabled={busy}
            />
          </label>

          <PasswordField label="Password" value={password} onChange={setPassword} />

          <label className="field">
            <span className="field-label">Confirm password</span>
            <input
              id="setup-confirm"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              disabled={busy}
            />
          </label>

          {weak && <p className="field-hint danger-text">{problems(password)[0]}.</p>}
          {mismatch && <p className="field-hint danger-text">The two passwords do not match.</p>}
          {error && <div className="panel-error modal-error">{error}</div>}

          <div className="modal-actions">
            <button type="submit" className="primary-btn" disabled={!ready}>
              {busy ? 'Creating…' : 'Create administrator'}
            </button>
          </div>
        </form>

        <p className="field-hint setup-note">
          Prefer a terminal? <code>python -m app.users create-admin &lt;username&gt;</code> on the
          server does the same thing, and is the way back in if you are ever locked out.
        </p>
      </div>
    </Modal>
  )
}
