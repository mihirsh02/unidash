import { useId, useState } from 'react'
import { checklist, generate } from '../lib/password'

/**
 * A new-password input: the rule shown as a checklist, and a way to be handed
 * one that already passes.
 *
 * Used by every place that sets a password - the setup screen, creating a
 * user, an admin resetting someone else's, and changing your own - so the four
 * of them cannot grow four different ideas of what is required or four
 * differently worded hints.
 *
 * Three decisions worth stating:
 *
 *   The checklist is always fully listed, with a tick or a dash against each
 *   line, rather than appearing item by item as you fail it. A list that grows
 *   and shrinks under the cursor is hard to read and impossible to plan
 *   against; one that sits still tells you what is left before you start.
 *
 *   Generate reveals. A password you cannot see is one you cannot write down
 *   or check against your manager, and the browser has already got it either
 *   way - hiding it at that moment protects nothing and loses the only chance
 *   to copy it.
 *
 *   Nothing here blocks submission. The field reports; the form decides, and
 *   the server decides after that. A disabled button with no explanation is
 *   the interaction people file bugs about.
 */
export default function PasswordField({
  label = 'Password',
  value,
  onChange,
  inputRef = null,
  autoComplete = 'new-password',
  required = true,
  hint = null,
}) {
  const id = useId()
  const [visible, setVisible] = useState(false)
  const [copied, setCopied] = useState(false)
  const items = checklist(value)
  const typing = value.length > 0

  const handleGenerate = () => {
    const produced = generate()
    onChange(produced)
    // Revealed on purpose: see the note above.
    setVisible(true)
    setCopied(false)
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard access can be refused by the browser or unavailable outside
      // a secure context. The password is on screen; saying nothing is better
      // than an error about a convenience.
      setCopied(false)
    }
  }

  return (
    <div className="field">
      {/* The controls sit on the LABEL's line, not on the input's. Beside the
          input they took a third of the row, so the password field ended
          short of every other field stacked with it - three inputs, three
          different right edges, in a dialog that is nothing but a column of
          them. Up here the input is full width like its neighbours and the
          controls still read as belonging to it. */}
      <div className="password-head">
        <span className="field-label" id={`${id}-label`}>
          {label}
        </span>
        <span className="password-tools">
          <button
            type="button"
            className="link-btn password-reveal"
            onClick={() => setVisible((shown) => !shown)}
            aria-pressed={visible}
          >
            {visible ? 'Hide' : 'Show'}
          </button>
          <button type="button" className="ghost-btn" onClick={handleGenerate}>
            Generate
          </button>
          {visible && typing && (
            <button type="button" className="link-btn" onClick={handleCopy}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
        </span>
      </div>

      <div className="password-row">
        <input
          ref={inputRef}
          id={id}
          type={visible ? 'text' : 'password'}
          className="password-input"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-rules`}
          required={required}
        />
      </div>

      {hint && <span className="field-hint">{hint}</span>}

      <ul className="password-rules" id={`${id}-rules`}>
        {items.map((item) => (
          <li
            key={item.id}
            className={`password-rule${item.met ? ' password-rule--met' : ''}`}
          >
            {/* The mark is decorative - the state is already in the class and,
                for a screen reader, in the text after it. */}
            <span className="password-rule-mark" aria-hidden="true">
              {item.met ? '✓' : '·'}
            </span>
            <span>
              {item.label}
              {!item.met && item.detail && typing ? ` — ${item.detail}` : ''}
            </span>
            <span className="visually-hidden">{item.met ? ' (met)' : ' (not yet met)'}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
