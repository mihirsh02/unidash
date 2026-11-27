import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { actionsFor, commandsOnPage, paletteEntries } from '../lib/palette'
import Modal from './Modal'

/**
 * The command palette: one field, and a list that narrows as it is typed
 * into - every server this account can see, and every action it may take
 * (lib/palette.js decides both). Ctrl+K or Cmd+K opens it from anywhere.
 *
 * A combobox in the ARIA sense: focus stays in the field the whole time, the
 * arrow keys move the highlight, and `aria-activedescendant` tells a screen
 * reader which option that is - the list itself is never focused. Enter runs
 * the highlighted entry; Escape, the close button and a press on the
 * backdrop close it (Modal), and focus goes back to whatever had it before.
 *
 * Choosing does not run anything here: the entry goes to `onChoose`, and the
 * shell runs it once the palette has closed and handed focus back - so a
 * dialog an action opens remembers the right control to return to.
 *
 * @param context  lib/palette.js PaletteContext, without `page`: the
 *                 controls on screen are read here, as the palette opens
 */
export default function CommandPalette({ fleet, domains, recent, context, onChoose, onClose }) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef(null)
  const listRef = useRef(null)
  const base = useId()
  const listId = `${base}-list`
  const optionId = (i) => `${base}-opt-${i}`

  // What is on the page behind, as the palette opens: the server page's own
  // buttons, which some actions press.
  const [page] = useState(() => commandsOnPage(document))
  const actions = useMemo(() => actionsFor({ ...context, page }), [context, page])
  const entries = useMemo(
    () => paletteEntries({ fleet, domains, recent, actions, query }),
    [fleet, domains, recent, actions, query]
  )
  const current = entries.length ? Math.min(active, entries.length - 1) : -1

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // The highlighted option kept in view as the arrows move it.
  useEffect(() => {
    if (current < 0) return
    listRef.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [current])

  const onKeyDown = (event) => {
    if (!entries.length) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((current + step + entries.length) % entries.length)
    } else if (event.key === 'PageDown' || event.key === 'PageUp') {
      event.preventDefault()
      const step = event.key === 'PageDown' ? 8 : -8
      setActive(Math.max(0, Math.min(entries.length - 1, current + step)))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (current >= 0) onChoose(entries[current])
    }
  }

  const titleId = `${base}-title`
  return (
    <Modal
      title="Command palette"
      titleId={titleId}
      className="modal--palette"
      backdropClassName="modal-backdrop--palette"
      onClose={onClose}
    >
      <div className="palette-body">
        <input
          ref={inputRef}
          name="palette"
          type="text"
          className="palette-input"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={current >= 0 ? optionId(current) : undefined}
          aria-label="Server or action"
          placeholder="Jump to a server, or type an action…"
          autoComplete="off"
          spellCheck="false"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActive(0)
          }}
          onKeyDown={onKeyDown}
        />
        <ul id={listId} ref={listRef} className="palette-list" role="listbox" aria-label="Results">
          {entries.map((entry, i) => (
            <li
              key={entry.key}
              id={optionId(i)}
              data-index={i}
              role="option"
              aria-selected={i === current}
              className={`palette-option${i === current ? ' is-active' : ''}`}
              // The field keeps focus: a press here must not take it away
              // before the click lands.
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => i !== current && setActive(i)}
              onClick={() => onChoose(entry)}
            >
              <span className="palette-option-label">{entry.label}</span>
              {entry.detail && <span className="palette-option-detail">{entry.detail}</span>}
              <span className="palette-option-kind">{entry.group}</span>
            </li>
          ))}
        </ul>
        {entries.length === 0 && <div className="palette-empty">Nothing matches “{query.trim()}”.</div>}
        <div className="visually-hidden" role="status" aria-live="polite">
          {entries.length === 1 ? '1 result' : `${entries.length} results`}
        </div>
      </div>
    </Modal>
  )
}
