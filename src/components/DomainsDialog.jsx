import { useEffect, useRef, useState } from 'react'
import useAuth from '../hooks/useAuth'
import { useRefresh } from '../hooks/usePrometheus'
import { createDomain, deleteDomain, updateDomain } from '../lib/inventory'
import { BackIcon, ClockIcon, PlusIcon, TrashIcon } from './Icons'
import MaintenancePanel from './MaintenancePanel'
import Modal from './Modal'

/**
 * Create, rename and remove domains, with each one's server count in view.
 *
 * The count is the reason this is a dialog rather than a settings page: the
 * decision to delete a domain depends entirely on how many machines are in it,
 * and that number is right here next to the button. Deleting unassigns those
 * servers rather than removing them, which the confirmation says explicitly —
 * "delete" next to a count of 12 should never leave anyone wondering whether
 * they just deleted twelve servers.
 */
export default function DomainsDialog({ domains, fleet, onClose, onChanged }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  // Which domain is being renamed, and to what. One at a time: a dialog full
  // of simultaneously editable rows invites losing an edit by clicking away.
  const [editing, setEditing] = useState(null)
  const [draft, setDraft] = useState('')
  const [confirming, setConfirming] = useState(null)
  // The domain whose maintenance windows are open in place of the list. In
  // this dialog rather than a second one on top of it: two modals would be
  // two focus traps fighting over the same Tab key.
  const [maintenanceOf, setMaintenanceOf] = useState(null)
  // The servers side's admin - the Super Admin or the Server admin - keeps the
  // domain list and a domain's maintenance windows, as the API does
  // (require_write, maintenance._guard).
  const { adminsServers } = useAuth()
  const { at } = useRefresh()

  const nameRef = useRef(null)
  useEffect(() => {
    nameRef.current?.focus()
  }, [])

  const countIn = (id) => fleet.filter((s) => s.domain === id).length

  // Every mutation ends the same way: tell the parent to refetch, and surface
  // whatever went wrong in one place rather than per button.
  const run = async (action) => {
    setBusy(true)
    setError(null)
    try {
      await action()
      await onChanged()
      return true
    } catch (err) {
      setError(err.message)
      return false
    } finally {
      setBusy(false)
    }
  }

  const add = async (e) => {
    e.preventDefault()
    const ok = await run(() =>
      createDomain({ name: name.trim(), description: description.trim() || null })
    )
    if (ok) {
      setName('')
      setDescription('')
      nameRef.current?.focus()
    }
  }

  const rename = async (domain) => {
    const next = draft.trim()
    if (!next || next === domain.name) {
      setEditing(null)
      return
    }
    if (await run(() => updateDomain(domain.id, { name: next }))) setEditing(null)
  }

  const remove = async (domain) => {
    if (await run(() => deleteDomain(domain.id))) setConfirming(null)
  }

  if (maintenanceOf) {
    return (
      <Modal title={`Maintenance · ${maintenanceOf.name}`} titleId="domains-title" className="alert-action-modal maint-modal" onClose={onClose}>
        <div className="modal-body">
          <MaintenancePanel
            domainId={maintenanceOf.id}
            scopeName={`every server in ${maintenanceOf.name}`}
            canEdit={adminsServers}
            now={at}
          />
          <div className="modal-actions">
            <button type="button" className="ghost-btn" onClick={() => setMaintenanceOf(null)}>
              <BackIcon />
              Domains
            </button>
          </div>
        </div>
      </Modal>
    )
  }

  return (
    <Modal title="Domains" titleId="domains-title" onClose={onClose}>
      <div className="modal-body">
        <p className="field-hint">
          A domain is your own grouping — <code>production</code>, <code>staging</code>, a site or
          a customer. No exporter can report it, so it is set here and on each server. Once a
          server has one you can filter and group the fleet by it.
        </p>

        <form className="domain-add" onSubmit={add}>
          <label className="field domain-add-name">
            <span className="field-label">New domain</span>
            <input name="domain-name"
              ref={nameRef}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Production"
              maxLength={48}
            />
          </label>
          <label className="field domain-add-desc">
            <span className="field-label">Description (optional)</span>
            <input name="domain-description"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Customer-facing, paged 24/7"
              maxLength={200}
            />
          </label>
          <button type="submit" className="primary-btn" disabled={!name.trim() || busy}>
            <PlusIcon />
            Add
          </button>
        </form>

        {error && <div className="panel-error modal-error">{error}</div>}

        {domains.length === 0 ? (
          <p className="panel-empty">No domains yet. The first one is the hardest.</p>
        ) : (
          <ul className="domain-list">
            {domains.map((domain) => {
              const count = countIn(domain.id)
              return (
                <li key={domain.id} className="domain-row">
                  {editing === domain.id ? (
                    <input name="domain-name"
                      className="domain-rename"
                      autoFocus
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onBlur={() => rename(domain)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') rename(domain)
                        if (e.key === 'Escape') {
                          // Cancel the rename and stop there. Without this
                          // the key carried on to the dialog's own handler
                          // and shut the whole thing, so backing out of a
                          // typo closed the screen you were working on.
                          e.stopPropagation()
                          setEditing(null)
                        }
                      }}
                      maxLength={48}
                      aria-label={`Rename ${domain.name}`}
                    />
                  ) : (
                    <button
                      type="button"
                      className="domain-name"
                      onClick={() => {
                        setEditing(domain.id)
                        setDraft(domain.name)
                      }}
                      title="Rename — the id stays the same, so nothing loses its domain"
                    >
                      <span className="domain-name-text">{domain.name}</span>
                      <code className="domain-id">{domain.id}</code>
                    </button>
                  )}

                  {domain.description && !editing && (
                    <span className="domain-desc">{domain.description}</span>
                  )}

                  <span className="domain-count">
                    {count} {count === 1 ? 'server' : 'servers'}
                  </span>

                  {/* Planned work for every server in the domain - an admin's,
                      like the domain itself. */}
                  {adminsServers && confirming !== domain.id && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => setMaintenanceOf(domain)}
                      disabled={busy}
                      aria-label={`Maintenance windows for ${domain.name}`}
                      title="Maintenance windows: silence every server in this domain for planned work"
                    >
                      <ClockIcon />
                    </button>
                  )}

                  {confirming === domain.id ? (
                    <span className="domain-confirm">
                      <span className="domain-confirm-text">
                        {count > 0
                          ? `Unassign ${count} and delete?`
                          : 'Delete this domain?'}
                      </span>
                      <button
                        type="button"
                        className="ghost-btn danger-btn"
                        onClick={() => remove(domain)}
                        disabled={busy}
                      >
                        Delete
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
                      className="icon-btn danger"
                      onClick={() => setConfirming(domain.id)}
                      disabled={busy}
                      title={
                        count > 0
                          ? `Delete this domain — its ${count} ${
                              count === 1 ? 'server' : 'servers'
                            } stay, unassigned`
                          : 'Delete this domain'
                      }
                    >
                      <TrashIcon />
                    </button>
                  )}
                </li>
              )
            })}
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
