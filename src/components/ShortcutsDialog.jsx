import { useEffect, useRef } from 'react'
import { SHORTCUTS } from '../lib/shortcuts'
import Modal from './Modal'

const Keys = ({ keys }) => (
  <span className="shortcut-keys">
    {keys.map((key, i) => (
      <kbd key={i}>{key}</kbd>
    ))}
  </span>
)

/**
 * "Keyboard shortcuts", opened with "?": the table in lib/shortcuts.js, as
 * the keys to press and what they do. Nothing to fill in, so focus goes to
 * the close button - Escape or Enter and it is gone.
 */
export default function ShortcutsDialog({ onClose }) {
  const bodyRef = useRef(null)
  useEffect(() => {
    bodyRef.current?.closest('.modal')?.querySelector('.modal-head button')?.focus()
  }, [])
  return (
    <Modal title="Keyboard shortcuts" titleId="shortcuts-title" className="modal--shortcuts" onClose={onClose}>
      <div className="modal-body" ref={bodyRef}>
        <table className="shortcut-table">
          <tbody>
            {SHORTCUTS.map((s) => (
              <tr key={s.label}>
                <th scope="row">
                  <Keys keys={s.keys} />
                  {s.or && (
                    <>
                      <span className="shortcut-or">or</span>
                      <Keys keys={s.or} />
                    </>
                  )}
                </th>
                <td>{s.label}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="shortcut-note">
          Two-key shortcuts are pressed one after the other: <kbd>g</kbd> then <kbd>o</kbd>. None of
          them is heard while you are typing in a field, except the palette’s.
        </p>
      </div>
    </Modal>
  )
}
