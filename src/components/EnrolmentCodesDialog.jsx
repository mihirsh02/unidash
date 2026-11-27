import { useCallback, useEffect, useRef, useState } from 'react'
import { NOTE_MAX, STATE_TEXT, TTL_CHOICES, TTL_DEFAULT, isRevocable } from '../lib/enrolment'
import { formatDateTime } from '../lib/format'
import { createEnrolmentCode, listEnrolmentCodes, revokeEnrolmentCode } from '../lib/inventory'
import { KeyIcon } from './Icons'
import Modal from './Modal'

// How often the list is re-read while the dialog is open, so a code flips to
// "used" when the machine it was issued for enrols, without a reload.
const LIST_REFRESH_MS = 30_000

/**
 * Issue, review and revoke agent enrolment codes. Administrators only; the
 * API refuses everyone else.
 *
 * A code is single-use and short-lived, and it is shown exactly once: the
 * create response is the only place the API ever returns it, so it is drawn
 * here, with a copy button and the two places it goes, and is gone when the
 * dialog closes. The list below says what became of every code - active,
 * used (and by which machine), expired or revoked - but never the code.
 */
export default function EnrolmentCodesDialog({ onClose }) {
  const [ttl, setTtl] = useState(TTL_DEFAULT)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  // The code just issued - the one time its value is known on this side.
  const [issued, setIssued] = useState(null)
  const [copyState, setCopyState] = useState(null)
  const [codes, setCodes] = useState(null)
  const [listError, setListError] = useState(null)
  const [confirming, setConfirming] = useState(null)

  const noteRef = useRef(null)
  const codeRef = useRef(null)
  const copyRef = useRef(null)
  useEffect(() => {
    noteRef.current?.focus()
  }, [])

  // Bumped to re-read the list: after every change, and on a timer.
  const [reloadKey, setReloadKey] = useState(0)
  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  useEffect(() => {
    const ac = new AbortController()
    listEnrolmentCodes(ac.signal)
      .then((rows) => {
        if (ac.signal.aborted) return
        setCodes(Array.isArray(rows) ? rows : [])
        setListError(null)
      })
      .catch((err) => {
        if (!ac.signal.aborted && err.name !== 'AbortError') setListError(err.message)
      })
    return () => ac.abort()
  }, [reloadKey])

  useEffect(() => {
    const timer = setInterval(reload, LIST_REFRESH_MS)
    return () => clearInterval(timer)
  }, [reload])

  // Once a code is on screen, the next thing anybody does is copy it.
  useEffect(() => {
    if (issued) copyRef.current?.focus()
  }, [issued])

  const create = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setCopyState(null)
    try {
      const created = await createEnrolmentCode({ ttlMinutes: ttl, note })
      setIssued(created)
      setNote('')
      reload()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (id) => {
    setBusy(true)
    setError(null)
    try {
      await revokeEnrolmentCode(id)
      setConfirming(null)
      // A revoked code on screen is a code somebody might still paste.
      if (issued?.id === id) setIssued(null)
      reload()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(issued.code)
      setCopyState('copied')
    } catch {
      // No clipboard - refused, or not a secure context. Select the code
      // instead, so one Ctrl+C finishes the job.
      codeRef.current?.focus()
      codeRef.current?.select()
      setCopyState('selected')
    }
  }

  return (
    <Modal title="Enrolment codes" titleId="enrol-title" className="enrol-modal" onClose={onClose}>
      <div className="modal-body">
        <p className="field-hint">
          A code lets one new machine install the agent and enrol itself. It works once, for as
          long as you choose below, and the machine then waits for approval like any other.
        </p>

        <form className="domain-add enrol-form" onSubmit={create}>
          <label className="field enrol-ttl">
            <span className="field-label">Valid for</span>
            <select name="code-lifetime" value={ttl} onChange={(e) => setTtl(Number(e.target.value))} disabled={busy}>
              {TTL_CHOICES.map((c) => (
                <option key={c.minutes} value={c.minutes}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field domain-add-desc">
            <span className="field-label">Note (optional)</span>
            <input name="code-note"
              ref={noteRef}
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Which machine it is for"
              maxLength={NOTE_MAX}
              disabled={busy}
            />
          </label>
          <button type="submit" className="primary-btn enrol-create" disabled={busy}>
            <KeyIcon />
            Create code
          </button>
        </form>

        {error && (
          <div className="panel-error modal-error" role="alert">
            {error}
          </div>
        )}

        {issued && (
          <section className="enrol-issued" aria-labelledby="enrol-issued-title">
            <h3 id="enrol-issued-title" className="enrol-issued-title">
              Copy this code now — it is not shown again
            </h3>
            <div className="enrol-code-row">
              <input name="enrolment-code"
                ref={codeRef}
                className="enrol-code"
                readOnly
                value={issued.code}
                aria-label="Enrolment code"
                onFocus={(e) => e.target.select()}
              />
              <button ref={copyRef} type="button" className="ghost-btn" onClick={copy}>
                Copy
              </button>
            </div>
            <p className="field-hint" role="status">
              {copyState === 'copied'
                ? 'Copied to the clipboard.'
                : copyState === 'selected'
                  ? 'The clipboard is not available here; the code is selected - press Ctrl+C.'
                  : `Single use. Expires ${formatDateTime(issued.expires_at)}.`}
            </p>
            <p className="field-hint">Where it goes:</p>
            <ul className="enrol-where">
              <li>
                Windows: <code>unidash-agent.exe install --api-url … --code …</code> from an
                elevated prompt, or paste it into the setup wizard.
              </li>
              <li>
                Linux: pass it as <code>UNIDASH_ENROLL_CODE</code> to the installer, e.g.{' '}
                <code>sudo UNIDASH_ENROLL_CODE=… ./unidash-install.sh</code>.
              </li>
            </ul>
          </section>
        )}

        <h3 className="enrol-list-title">Issued codes</h3>
        {listError && <div className="panel-error modal-error">{listError}</div>}
        {codes == null ? (
          !listError && <p className="panel-empty">Loading…</p>
        ) : codes.length === 0 ? (
          <p className="panel-empty">No codes issued yet.</p>
        ) : (
          <ul className="domain-list enrol-list">
            {codes.map((c) => (
              <li key={c.id} className={`domain-row enrol-row enrol-row--${c.state}`}>
                <span className={`enrol-state enrol-state--${c.state}`}>
                  {STATE_TEXT[c.state] ?? c.state}
                </span>
                <span className="enrol-main">
                  <span className="domain-name-text">{c.note || 'No note'}</span>
                  <span className="domain-desc">
                    {c.state === 'used'
                      ? `Used ${formatDateTime(c.used_at)}${c.used_by ? ` by ${c.used_by}` : ''}`
                      : c.state === 'active'
                        ? `Expires ${formatDateTime(c.expires_at)}`
                        : `Issued ${formatDateTime(c.created_at)}`}
                  </span>
                </span>
                {isRevocable(c) &&
                  (confirming === c.id ? (
                    <span className="domain-confirm">
                      <span className="domain-confirm-text">Revoke this code?</span>
                      <button
                        type="button"
                        className="ghost-btn danger-btn"
                        onClick={() => revoke(c.id)}
                        disabled={busy}
                      >
                        Revoke
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => setConfirming(null)}
                        disabled={busy}
                      >
                        Keep
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => setConfirming(c.id)}
                      disabled={busy}
                      aria-label={`Revoke the code${c.note ? ` for ${c.note}` : ''}`}
                    >
                      Revoke
                    </button>
                  ))}
              </li>
            ))}
          </ul>
        )}

        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </Modal>
  )
}
