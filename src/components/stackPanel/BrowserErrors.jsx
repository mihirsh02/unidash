import { useState } from 'react'
import { useClientErrors } from '../../hooks/useStackDiagnostics'
import { ChevronIcon } from '../Icons'
import { ago } from './format'

/**
 * "Browser errors (24h)" and, behind it, the reports themselves: when, which
 * page, what it said, who was signed in, and the stack under a disclosure -
 * the one place those can be read without a shell on the host.
 */
export default function BrowserErrors({ count, now }) {
  const [open, setOpen] = useState(false)
  const { entries, error } = useClientErrors(open)
  const shownCount = count == null ? '—' : String(Math.round(count))
  return (
    <>
      <div className="stack-row">
        <span className="stack-label">Browser errors (24h)</span>
        <button
          type="button"
          className={`stack-value stack-toggle${count > 20 ? ' text-warn' : ''}`}
          aria-expanded={open}
          aria-controls="stack-client-errors"
          title={open ? 'Hide the reports' : 'Show the last reports browsers sent'}
          onClick={() => setOpen((o) => !o)}
        >
          {shownCount}
          <ChevronIcon className="stack-toggle-caret" />
        </button>
      </div>
      {open && (
        <div className="stack-client-errors" id="stack-client-errors">
          {error ? (
            <div className="stack-note text-crit">{error}</div>
          ) : entries == null ? (
            <div className="stack-note">Loading…</div>
          ) : entries.length === 0 ? (
            <div className="stack-note">None reported since the API started.</div>
          ) : (
            <>
              <div className="stack-note">
                The last {entries.length} since the API started, newest first.
              </div>
              <ul className="stack-config-list stack-client-list">
                {entries.map((e, i) => (
                  <li key={`${e.at}-${i}`}>
                    <div className="stack-client-meta">
                      {ago(Date.parse(e.at) / 1000, now)} · {e.kind} · <code>{e.page}</code>
                      {e.user ? ` · ${e.user}` : ''}
                      {e.source ? ` · ${e.source}` : ''}
                    </div>
                    <div className="stack-client-message">{e.message}</div>
                    {e.stack && (
                      <details className="stack-client-stack">
                        <summary>Stack · build {e.version}</summary>
                        <pre>{e.stack}</pre>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </>
  )
}
