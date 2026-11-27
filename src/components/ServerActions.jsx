import { useContext } from 'react'
import { DockClose } from '../hooks/dockClose'
import ActionDock, { ActionGroup } from './ActionDock'
import { ExportIncident, ExportReport } from './ExportButtons'
import DetailLifecycle from './serverDetail/DetailLifecycle'
import DetailSettings from './serverDetail/DetailSettings'

/**
 * The server page's actions, behind one round button in the bottom right
 * corner: its files, its settings and its lifecycle, in three groups. They
 * used to be ten controls across the header, wrapping differently at every
 * width; the header now says only which machine this is.
 *
 * The controls are the header's own components, handed the same props and
 * behind the same gates, so who may do what is exactly what it was: the
 * files for anyone signed in (a viewer's panel holds only Export), the
 * settings and the lifecycle for a writer. A signed-out browser may do none
 * of it, and gets no button at all.
 *
 * The ball and its panel are ActionDock's, shared with the overviews
 * (FleetActions.jsx). The command palette still finds Maintenance, Export
 * data and Incident PDF by their `data-command` in the hidden panel;
 * Maintenance opens its dialog and leaves the panel closed.
 *
 * @param attempt  the page's wrapper that shows a refused change
 * @param onPlan   opens the maintenance dialog, which the page renders
 */
export default function ServerActions({
  server,
  fleet,
  domains,
  canWrite,
  authenticated,
  asOf,
  attempt,
  onDomainChange,
  onHostChange,
  onRoleChange,
  onDeviceTypeChange,
  onStateChange,
  onDelete,
  onPlan,
}) {
  // The export's own gate, the widest of the three: nothing in the panel is
  // for a caller that may not have even that.
  if (!canWrite && !authenticated) return null

  return (
    <ActionDock label="Server actions">
      <ActionGroup title="Export">
        {/* The whole page as a file. Gated on being SIGNED IN (the check
            above) rather than on being able to write: a viewer is already
            looking at this machine, so a file of what is on the screen tells
            them nothing new, and refusing it would make the role useless for
            the reporting it exists to do. */}
        <div className="detail-exports">
          <ExportReport server={server} asOf={asOf} />
          {/* Only for a host that is actually down: the incident report's
              whole subject is an outage, and there is nothing to write
              about a machine that is answering. */}
          {server.status === 'down' && <ExportIncident server={server} />}
        </div>
      </ActionGroup>

      {/* A viewer's role, which is information rather than an action, stays
          in the header (ServerDetail); these two groups are a writer's. */}
      {canWrite && (
        <ActionGroup title="This server">
          <DetailSettings
            server={server}
            fleet={fleet}
            domains={domains}
            canWrite={canWrite}
            attempt={attempt}
            onDomainChange={onDomainChange}
            onHostChange={onHostChange}
            onRoleChange={onRoleChange}
            onDeviceTypeChange={onDeviceTypeChange}
          />
        </ActionGroup>
      )}

      {canWrite && (
        <ActionGroup title="Lifecycle">
          <Lifecycle
            server={server}
            canWrite={canWrite}
            attempt={attempt}
            onStateChange={onStateChange}
            onDelete={onDelete}
            onPlan={onPlan}
          />
        </ActionGroup>
      )}
    </ActionDock>
  )
}

/**
 * The lifecycle group's controls, with Maintenance closing the panel first.
 * Maintenance is a dialog: it opens over a closed panel, and it is handed the
 * ball to give focus back to - the Maintenance button itself is hidden by
 * then, and a dialog that restores focus to a hidden control leaves it on
 * nothing.
 */
function Lifecycle({ onPlan, ...props }) {
  const close = useContext(DockClose)
  return (
    <DetailLifecycle
      {...props}
      onPlan={() => {
        close(true)
        onPlan()
      }}
    />
  )
}
