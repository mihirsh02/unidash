import { useId, useRef, useState } from 'react'
import useDismiss from '../hooks/useDismiss'
import { ChevronIcon } from './Icons'

/**
 * Which domains an account is granted, as one control.
 *
 * A dropdown of checkboxes rather than a row of them: the row grew with the
 * domain list and, past four or five, was most of the form. Closed, this is
 * one line that says what is chosen; open, it is the list.
 *
 * "Every server" is the first entry and is exclusive. Ticking it clears the
 * list and disables the rest - there is nothing left to add to everything -
 * and ticking any one domain clears it. That rule is enforced here in the
 * control, not left to the server's normalisation, so what the form shows is
 * exactly what it will send.
 *
 * The value is `{ all: boolean, ids: string[] }`, the two halves the server
 * takes (`all_domains` and `domains`). `allowAll` is whether "Every server"
 * is offered at all: a domain moderator that holds a list may only hand on from
 * that list, so it is not shown an option the server would refuse.
 */
const summarise = (value, domains, placeholder) => {
  if (value.all) return 'Every server'
  if (!value.ids.length) return placeholder
  const names = value.ids.map((id) => domains.find((d) => d.id === id)?.name || id)
  // Two names read as a phrase; three or more are a count, or the button is
  // as wide as the list it stands in for.
  return names.length <= 2 ? names.join(', ') : `${names.length} domains`
}

export default function DomainPicker({
  domains,
  value,
  onChange,
  disabled = false,
  allowAll = true,
  placeholder = 'Choose domains…',
  label,
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  const listId = useId()

  // Click-away closes the list; Escape is handled below.
  useDismiss(open, setOpen, rootRef, { escapeOn: null })

  // Escape closes the list and stops there. It used to be a window listener,
  // beside the dialog's own - so one Escape inside the Users dialog shut the
  // list AND the whole dialog, and with it whatever was half filled in. Here,
  // on the picker, it is handled before the key can reach the dialog, the
  // same way DomainsDialog's rename field does it. Focus goes back to the
  // button, so a keyboard user is not left on a control that has gone.
  const onKeyDown = (e) => {
    if (e.key !== 'Escape' || !open) return
    e.stopPropagation()
    setOpen(false)
    buttonRef.current?.focus()
  }

  const chooseAll = (checked) => onChange({ all: checked, ids: [] })
  const chooseOne = (id, checked) =>
    onChange({
      all: false,
      ids: checked ? [...value.ids.filter((d) => d !== id), id] : value.ids.filter((d) => d !== id),
    })

  const empty = !value.all && value.ids.length === 0

  return (
    <div className="domain-picker" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className={`domain-picker-button${open ? ' open' : ''}${empty ? ' empty' : ''}`}
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={label}
      >
        <span className="domain-picker-summary">{summarise(value, domains, placeholder)}</span>
        <ChevronIcon className={open ? 'chevron-up' : 'chevron-down'} />
      </button>

      {open && (
        <div className="domain-picker-list" id={listId} role="group" aria-label={label}>
          {allowAll && (
            <label className="domain-picker-option domain-picker-option--all">
              <input name="all-domains"
                type="checkbox"
                checked={value.all}
                onChange={(e) => chooseAll(e.target.checked)}
                disabled={disabled}
              />
              <span>Every server</span>
              <span className="domain-picker-note">all domains, filed or not, now and later</span>
            </label>
          )}
          {domains.length === 0 ? (
            <div className="domain-picker-empty">No domains exist yet.</div>
          ) : (
            domains.map((d) => (
              <label
                key={d.id}
                className={`domain-picker-option${value.all ? ' domain-picker-option--covered' : ''}`}
                title={value.all ? 'Already included in every server' : undefined}
              >
                <input name="domain"
                  type="checkbox"
                  checked={value.all || value.ids.includes(d.id)}
                  onChange={(e) => chooseOne(d.id, e.target.checked)}
                  // Nothing to add to everything. Shown ticked and greyed, so
                  // the list still says what the account will see.
                  disabled={disabled || value.all}
                />
                <span>{d.name}</span>
              </label>
            ))
          )}
        </div>
      )}
    </div>
  )
}
