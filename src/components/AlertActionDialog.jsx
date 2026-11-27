import { useEffect, useRef, useState } from 'react'
import useAuth from '../hooks/useAuth'
import {
  COMMENT_MAX,
  SILENCE_DURATIONS,
  SILENCE_MAX_MINUTES,
  SILENCE_MIN_MINUTES,
  acknowledgeAlert,
  matcherText,
  minutesOf,
  silenceAlert,
  silenceMatchers,
} from '../lib/incidents'
import Modal from './Modal'

/**
 * Silence an alert, or acknowledge it - the two dialogs behind an alert row's
 * actions (ActiveAlertsPanel), one chunk loaded on the first press.
 *
 * Silence stops delivery for a while and needs a reason; the dialog shows
 * the matchers it will send, so what is being silenced is never a guess.
 * "This alert everywhere" is an admin's: a domain moderator silences an alert on
 * one of its own servers, which is also all the API will accept from one.
 *
 * Acknowledge stops nothing. It says "I have this" on the row, on the next
 * Cliq card for the alert and in the channel, with an optional note.
 *
 * `onDone(patch)` is handed what the row should show until the next answer
 * from the API confirms it.
 */
export default function AlertActionDialog({ kind, alert, onClose, onDone }) {
  return kind === 'silence' ? (
    <SilenceDialog alert={alert} onClose={onClose} onDone={onDone} />
  ) : (
    <AckDialog alert={alert} onClose={onClose} onDone={onDone} />
  )
}

function AlertLine({ alert }) {
  return (
    <p className="field-hint alert-action-subject">
      <strong>{alert.summary || alert.name}</strong>
      {alert.host ? ` · ${alert.host}` : ''}
    </p>
  )
}

function SilenceDialog({ alert, onClose, onDone }) {
  const { isAdmin, user } = useAuth()
  const onServer = Boolean(alert.labels?.server_id)
  const [scope, setScope] = useState(onServer ? 'server' : 'everywhere')
  const [choice, setChoice] = useState(String(SILENCE_DURATIONS[0].minutes))
  const [amount, setAmount] = useState('2')
  const [unit, setUnit] = useState('hours')
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const reasonRef = useRef(null)
  useEffect(() => {
    reasonRef.current?.focus()
  }, [])

  const minutes = choice === 'custom' ? minutesOf(amount, unit) : Number(choice)
  const inRange = minutes != null && minutes >= SILENCE_MIN_MINUTES && minutes <= SILENCE_MAX_MINUTES
  const matchers = silenceMatchers(alert, scope)
  const ready = inRange && comment.trim().length > 0 && !busy

  const submit = async (e) => {
    e.preventDefault()
    if (!ready) return
    setBusy(true)
    setError(null)
    try {
      const made = await silenceAlert({ matchers, durationMinutes: minutes, comment })
      onDone({
        state: 'silenced',
        silence: { id: made.id, endsAt: made.endsAt, createdBy: user, comment: comment.trim(), maintenance: false },
      })
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <Modal title="Silence alert" titleId="silence-title" className="alert-action-modal" onClose={onClose}>
      <form className="modal-body alert-action-form" onSubmit={submit}>
        <AlertLine alert={alert} />
        <p className="field-hint">
          Nothing matching is delivered to Cliq until the silence ends. The alert stays on the
          dashboard, marked silenced.
        </p>

        {isAdmin && onServer ? (
          <fieldset className="alert-action-scope">
            <legend className="field-label">What to silence</legend>
            <label className="checkbox-field">
              <input type="radio" name="silence-scope" value="server" checked={scope === 'server'} onChange={() => setScope('server')} />
              <span>This alert on {alert.host || 'this server'}</span>
            </label>
            <label className="checkbox-field">
              <input type="radio" name="silence-scope" value="everywhere" checked={scope === 'everywhere'} onChange={() => setScope('everywhere')} />
              <span>This alert everywhere</span>
            </label>
          </fieldset>
        ) : null}

        <div className="field">
          <span className="field-label" id="silence-matchers">Matchers</span>
          <ul className="alert-action-matchers" aria-labelledby="silence-matchers">
            {matchers.map((m) => (
              <li key={m.name}>
                <code>{matcherText(m)}</code>
              </li>
            ))}
          </ul>
        </div>

        <div className="alert-action-row">
          <label className="field">
            <span className="field-label">For</span>
            <select name="silence-duration" value={choice} onChange={(e) => setChoice(e.target.value)} disabled={busy}>
              {SILENCE_DURATIONS.map((d) => (
                <option key={d.minutes} value={d.minutes}>
                  {d.label}
                </option>
              ))}
              <option value="custom">Custom…</option>
            </select>
          </label>
          {choice === 'custom' && (
            <>
              <label className="field alert-action-amount">
                <span className="field-label">Length</span>
                <input name="silence-amount" type="number" min="1" step="1" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} />
              </label>
              <label className="field">
                <span className="field-label">Unit</span>
                <select name="silence-unit" value={unit} onChange={(e) => setUnit(e.target.value)} disabled={busy}>
                  <option value="minutes">minutes</option>
                  <option value="hours">hours</option>
                  <option value="days">days</option>
                </select>
              </label>
            </>
          )}
        </div>
        {!inRange && (
          <p className="field-hint field-hint--warn" role="status">
            A silence lasts from 15 minutes to 30 days.
          </p>
        )}

        <label className="field">
          <span className="field-label">Reason</span>
          <input
            name="silence-reason"
            ref={reasonRef}
            type="text"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            maxLength={COMMENT_MAX}
            placeholder="Why, so the next person knows"
            required
            disabled={busy}
          />
        </label>

        {error && (
          <div className="panel-error modal-error" role="alert">
            {error}
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary-btn" disabled={!ready}>
            {busy ? 'Silencing…' : 'Silence'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function AckDialog({ alert, onClose, onDone }) {
  const { user } = useAuth()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const noteRef = useRef(null)
  useEffect(() => {
    noteRef.current?.focus()
  }, [])

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const made = await acknowledgeAlert(alert, note)
      const first = made?.acknowledged?.[0]
      onDone({ acknowledged: { by: first?.by ?? user, at: first?.at ?? null, note: note.trim() || null } })
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <Modal title="Acknowledge alert" titleId="ack-title" className="alert-action-modal" onClose={onClose}>
      <form className="modal-body alert-action-form" onSubmit={submit}>
        <AlertLine alert={alert} />
        <p className="field-hint">
          Says you are on it - on this row, on the next Cliq message for it and in the channel now.
          Delivery carries on; silence it if nobody should be told.
        </p>
        <label className="field">
          <span className="field-label">Note (optional)</span>
          <input
            name="ack-note"
            ref={noteRef}
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={COMMENT_MAX}
            placeholder="looking at it"
            disabled={busy}
          />
        </label>
        {error && (
          <div className="panel-error modal-error" role="alert">
            {error}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="primary-btn" disabled={busy}>
            {busy ? 'Acknowledging…' : 'Acknowledge'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
