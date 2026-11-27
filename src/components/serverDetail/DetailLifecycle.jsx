// The server page's lifecycle controls: plan maintenance, approve,
// restore, reactivate or mark inactive, archive, and the trash. The action
// panel's third group (ServerActions.jsx).

import { TrashIcon } from '../Icons'
import GatedAction from '../GatedAction'

/** `onPlan` opens the maintenance dialog, which the page renders. */
export default function DetailLifecycle({ server, canWrite, attempt, onStateChange, onDelete, onPlan }) {
  // Uncompiled, as it was while it was part of the page: see ServerDetail.
  'use no memo'
  return (
    <div className="detail-lifecycle">
    {/* Planned work: a window in which this machine's alerts are
        silenced (backend maintenance.py). Beside the lifecycle because it
        is the lighter cousin of "Mark inactive" - alerts held back for a
        while, not for good. */}
    <GatedAction gated={!canWrite}>
      <button
        type="button"
        className="ghost-btn detail-state-btn"
        onClick={onPlan}
        // What the command palette presses (lib/palette.js).
        data-command="maintenance"
        title="Plan a maintenance window: silence this server's alerts while it is worked on"
      >
        Maintenance
      </button>
    </GatedAction>
    {/* Lifecycle, not settings: which of these a machine is in decides
        whether it is scraped and whether being unreachable is an
        incident. Shown as the two things you can do from here rather than
        three radio buttons including "the one you already are". */}
    <GatedAction gated={!canWrite}>
      {server.state === 'pending' ? (
        <button
          type="button"
          className="primary-btn detail-state-btn"
          onClick={() => attempt(onStateChange(server, 'active'))}
          title="Accept this self-registered machine into the fleet"
        >
          Approve
        </button>
      ) : server.state === 'archived' || server.state === 'trashed' ? (
        <button
          type="button"
          className="primary-btn detail-state-btn"
          onClick={() => attempt(onStateChange(server, 'active'))}
          title="Put this server back in the fleet and scrape it again"
        >
          Restore
        </button>
      ) : server.state === 'inactive' ? (
        <button
          type="button"
          className="ghost-btn detail-state-btn"
          onClick={() => attempt(onStateChange(server, 'active'))}
          title="Monitor and alert on this server again"
        >
          Reactivate
        </button>
      ) : (
        <button
          type="button"
          className="ghost-btn detail-state-btn"
          onClick={() => attempt(onStateChange(server, 'inactive'))}
          title="Keep collecting metrics, but raise no alerts"
        >
          Mark inactive
        </button>
      )}
    </GatedAction>
    {/* Out of the fleet but not forgotten: stops the scraping and hides the
        machine everywhere except the rail's Archived view, keeping the
        record so it can come back with one click. Reversible, so it does
        not ask; Delete, which is not, does. */}
    {server.state !== 'archived' && server.state !== 'trashed' && (
      <GatedAction gated={!canWrite}>
        <button
          type="button"
          className="ghost-btn detail-state-btn"
          onClick={() => attempt(onStateChange(server, 'archived'))}
          title="Stop scraping and hide from the fleet, keeping the record"
        >
          Archive
        </button>
      </GatedAction>
    )}
    {/* Two doors out. The trash is reversible for seven days, so it does
        not ask; permanent deletion is offered only from inside the trash,
        and asks. */}
    {server.state === 'trashed' ? (
      <GatedAction gated={!canWrite}>
        <button
          type="button"
          className="ghost-btn detail-state-btn danger-text"
          onClick={() => attempt(onDelete(server))}
          title="Delete this server now instead of waiting for the trash to empty"
        >
          Delete permanently
        </button>
      </GatedAction>
    ) : (
      <GatedAction gated={!canWrite}>
        {/* Worded, where the header had room for only the bin: in the
            action panel it is one of four buttons of a size, and a bare
            icon among three words read as a different kind of control. */}
        <button
          type="button"
          className="ghost-btn detail-state-btn danger-text"
          onClick={() => attempt(onStateChange(server, 'trashed'))}
          title="Move to the trash: stops scraping, deleted for good after 7 days"
        >
          <TrashIcon />
          Delete
        </button>
      </GatedAction>
    )}
    </div>
  )
}
