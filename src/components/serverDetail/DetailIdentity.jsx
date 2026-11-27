// The first row of the server page's header: back to the fleet, the
// machine's name (and renaming it), what it reports itself as, what it
// runs on and hosts, and its status.

import { useState } from 'react'
import { BackIcon, PenIcon } from '../Icons'
import GatedAction from '../GatedAction'
import PlatformMark from '../PlatformMark'

/**
 * `reportedName` is what the machine calls itself (null when it has never
 * said); `attempt` is the page's wrapper that shows a refused change.
 */
export default function DetailIdentity({ server, reportedName, canWrite, attempt, onBack, onNameChange, onOpenServer }) {
  // Uncompiled, as it was while it was part of the page: see ServerDetail.
  'use no memo'
  // Renaming. `draft` null means "not editing"; an empty string is a real
  // state - the field cleared - and the two must not be confused.
  const [draft, setDraft] = useState(null)
  const [renaming, setRenaming] = useState(false)

  const submitName = async (value) => {
    const wanted = (value ?? '').trim()
    // Blank or unchanged is a cancel, not a write: the API requires 1-64
    // characters, and a no-op PATCH would still cost a round trip.
    if (!wanted || wanted === server.name) {
      setDraft(null)
      return
    }
    setRenaming(true)
    try {
      await attempt(onNameChange?.(server, wanted))
      setDraft(null)
    } finally {
      setRenaming(false)
    }
  }

  return (
    <div className="detail-top">
    <button type="button" className="icon-btn detail-back" onClick={onBack} title="Back to fleet" aria-label="Back to fleet">
      <BackIcon />
    </button>
    <div className="detail-id">
      {draft === null ? (
        <div className="detail-name">
          <h2>{server.name}</h2>
          {/* What it runs on, beside the name the way the card's icon
              tile says it: WSL, or a VM named for its hypervisor or
              cloud. Nothing for a machine on its own hardware. */}
          <PlatformMark server={server} withLabel className="detail-platform" />
          {/* Dim until the header is hovered or the button takes focus, so
              it never competes with the machine's name. */}
          <GatedAction gated={!canWrite}>
            <button
              type="button"
              className="name-edit"
              onClick={() => setDraft(server.name)}
              title="Rename this server"
              aria-label={`Rename ${server.name}`}
            >
              <PenIcon />
            </button>
          </GatedAction>
        </div>
      ) : (
        <form
          className="detail-name-edit"
          onSubmit={(e) => {
            e.preventDefault()
            submitName(draft)
          }}
        >
          <input name="server-name"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setDraft(null)}
            /* Cleared, the placeholder is what the machine calls itself -
               the real name, shown where it is being typed over. */
            placeholder={reportedName || 'Name for this server'}
            maxLength={64}
            autoFocus
            disabled={renaming}
            spellCheck={false}
            aria-label="Server name"
          />
          <button type="submit" className="primary-btn" disabled={renaming || !draft.trim()}>
            Save
          </button>
          <button type="button" className="ghost-btn" onClick={() => setDraft(null)} disabled={renaming}>
            Cancel
          </button>
          <span className="name-count">{draft.length}/64</span>
        </form>
      )}
      {/* Only when the two differ - a server already named after its
          hostname has nothing to reset. */}
      {draft === null && reportedName && reportedName !== server.name && (
        <span className="detail-reported">
          reports itself as <code>{reportedName}</code>
          <GatedAction gated={!canWrite}>
            <button type="button" className="link-btn" onClick={() => submitName(reportedName)}>
              Reset
            </button>
          </GatedAction>
        </span>
      )}
      {/* Where this machine lives, and what lives in it. Links, because
          the natural next question about a guest is "and the host?" */}
      {(server.host || server.guests?.length > 0) && (
        <span className="detail-runs-on">
          {server.host && (
            <>
              runs on{' '}
              <button type="button" className="link-btn" onClick={() => onOpenServer?.(server.host.id)}>
                {server.host.name}
              </button>
            </>
          )}
          {server.host && server.guests?.length > 0 && ' · '}
          {server.guests?.length > 0 && (
            <>
              hosts{' '}
              {server.guests.map((g, i) => (
                <span key={g.id}>
                  {i > 0 && ', '}
                  <button type="button" className="link-btn" onClick={() => onOpenServer?.(g.id)}>
                    {g.name}
                  </button>
                </span>
              ))}
            </>
          )}
        </span>
      )}
    </div>
    <span className={`server-status status-${server.status}`}>
      <span className={`status-dot dot-${server.status}`} />
      {server.status}
    </span>
    </div>
  )
}
