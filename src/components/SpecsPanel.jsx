import { dialectFor, roleQueries } from '../metrics'
import { useQueryMany } from '../hooks/usePrometheus'
import useAuth from '../hooks/useAuth'
import useAgentVersions from '../hooks/useAgentVersions'
import GatedAction from './GatedAction'
import { agentStatus } from '../lib/agentVersion'
import Skeleton from './Skeleton'
import { ChipIcon } from './Icons'
import PlatformMark from './PlatformMark'
import { partitionRows } from '../lib/partitions'
import { PUBLIC_SPEC_ROWS, SPEC_ROLES, specRows } from '../lib/specs'
import { thresholdsFor } from '../lib/thresholds'
import { deviceTypeInfo, deviceTypeOf } from '../lib/deviceTypes'
import PartitionsPopover from './PartitionsPopover'

export default function SpecsPanel({ server, onAgentUpdate }) {
  const { authenticated, canWrite } = useAuth()
  // Which UniDash agent the machine runs, against the one the API ships.
  // From the inventory row and one small read, not from Prometheus, so it is
  // there at once and says the same thing whether the machine is up or not.
  const shipped = useAgentVersions()
  const agent = agentStatus(server, shipped)
  const dialect = dialectFor(server.os)
  // By server, not by address: the machine is the same whichever of its
  // addresses answered the scrape.
  const q = roleQueries(server)

  // A machine that is down still *is* something, and that is exactly when
  // someone needs to know what: which model is in the rack, how much RAM it
  // had, which disks to expect. Asked at `now`, every row below goes blank a
  // few minutes after the last scrape, because Prometheus marks the series
  // stale - the panel empties precisely when it becomes useful.
  //
  // So for a host that is down, the same queries are evaluated at the last
  // moment it was up, and the panel says so. Nothing is cached or stored on
  // our side: the history is already in Prometheus, and this just asks it the
  // question at the right timestamp. `lastSeen` is looked up once for the
  // whole fleet (useFleet) and arrives on the server.
  const asOf = server.status === 'down' && server.lastSeen != null ? server.lastSeen : null

  // Seventeen facts, one request, once a minute. Everything here is what the
  // machine *is* - cores, memory, model, disks - and changes when hardware
  // does, not every scrape; the used-space figures drift by the minute at
  // most. Seventeen separate fetches every 15 seconds was the single largest
  // cost on this page, for numbers that did not move between them.
  const specs = useQueryMany(
    Object.fromEntries(Object.entries(SPEC_ROLES).map(([key, role]) => [key, q(role)])),
    asOf,
    60_000
  )
  const rows = specRows(server, specs.rows)

  // See PUBLIC_SPEC_ROWS (lib/specs.js) for why this is an allow-list.
  const visibleRows = authenticated ? rows : rows.filter((row) => PUBLIC_SPEC_ROWS.has(row.label))

  const pending = specs.loading

  // Every partition, for the button in the head. Signed in only: like the
  // storage rows it is a specification of the machine (see PUBLIC_SPEC_ROWS),
  // and the API withholds the _info series it is labelled from anyway.
  const partitions = authenticated
    ? partitionRows(server.os, {
        sizes: specs.rows('partitions').data,
        free: specs.rows('partitionsFree').data,
        info: specs.rows('partitionInfo').data,
        disks: specs.rows('partitionDisks').data,
        swap: { total: specs.rows('swapTotal').data, free: specs.rows('swapFree').data },
      })
    : []

  return (
    <section className="panel specs-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--specs">
          <ChipIcon />
          <span>Specifications</span>
        </div>
        {pending ? <span className="panel-loading">loading…</span> : <PartitionsPopover rows={partitions} thresholds={thresholdsFor(server, 'disk')} />}
      </div>

      {/* The three facts the inventory already knows are shown at once; the
          rest arrive with the batch. Until they do, their outline holds the
          space so the row does not grow by half when they land. */}
      <dl className={`spec-list ${pending ? '' : 'reveal'}`}>
        {visibleRows.map((row) => (
          <div key={row.label} className="spec-row">
            <dt>{row.label}</dt>
            <dd>
              {row.platform ? (
                <PlatformMark server={row.platform} withLabel="long" className="spec-platform" />
              ) : (
                row.value
              )}
            </dd>
          </div>
        ))}
        {/* An update is a request, not a command: the agent fetches the
            shipped script on its next announcement, if its host allows it
            (agents/README.md, "Self-update"). Withdrawable until then. */}
        {agent && (
          <div className="spec-row spec-agent">
            <dt>Agent</dt>
            <dd>
              {agent.detail}
              <GatedAction gated={!canWrite || !onAgentUpdate}>
                {agent.canUpdate && (
                  <button
                    type="button"
                    className="link-btn spec-agent-action"
                    onClick={() => onAgentUpdate(server, true)}
                    title="Have this machine's agent replace itself with the version UniDash ships, on its next announcement"
                  >
                    Update agent
                  </button>
                )}
                {agent.requested && (
                  <button
                    type="button"
                    className="link-btn spec-agent-action"
                    onClick={() => onAgentUpdate(server, false)}
                    title="Withdraw the update request"
                  >
                    Cancel
                  </button>
                )}
              </GatedAction>
            </dd>
          </div>
        )}
        {pending && visibleRows.length < 8 && (
          <Skeleton rows={8 - visibleRows.length} className="skeleton--spec" />
        )}
      </dl>

      {/* A network device without HOST-RESOURCES-MIB has no processor or
          memory to report. The rows above are still worth showing - they are
          what we know without asking the device - so this says what is
          missing rather than replacing them. Only once the batch has
          answered: until then "reports nothing" would be a guess. */}
      {/* Not for a UPS, a PDU or a sensor box, which are never asked for
          processors and memory (lib/deviceTypes.js hostResources). */}
      {dialect.inventoryNote &&
        deviceTypeInfo(deviceTypeOf(server))?.hostResources !== false &&
        !pending &&
        !rows.some((row) => row.label === 'CPU' || row.label === 'Memory') && (
        <div className="spec-note">{dialect.inventoryNote}</div>
      )}
    </section>
  )
}
