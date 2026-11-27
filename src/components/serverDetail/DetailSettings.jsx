// The server page's settings: its domain, the machine it runs inside and
// its role - or, for a network device, what kind of device it is and the
// machine it runs inside. Each saves on pick.

import { ROLES, roleLabel } from '../../lib/thresholds'
import { DEVICE_TYPES, deviceTypeLabel, deviceTypeOf } from '../../lib/deviceTypes'
import GatedAction from '../GatedAction'

export default function DetailSettings({
  server,
  fleet,
  domains,
  canWrite,
  attempt,
  onDomainChange,
  onHostChange,
  onRoleChange,
  onDeviceTypeChange,
}) {
  // Uncompiled, as it was while it was part of the page: see ServerDetail.
  'use no memo'
  const deviceType = deviceTypeOf(server)
  return (
    <div className="detail-settings">
    {/* What kind of network device this is, which decides what it is asked
        over SNMP and which panel its page has (lib/deviceTypes.js). A
        writer's is a picker that saves on pick; a viewer is told it, as a
        fact about the device. */}
    {deviceType &&
      (canWrite ? (
        <label className="control detail-domain detail-device-type">
          <span className="control-label">Type</span>
          <select name="device-type"
            value={deviceType}
            onChange={(e) => attempt(onDeviceTypeChange?.(server, e.target.value))}
            aria-label="Device type"
            title="What kind of device this is - it decides what UniDash asks it for"
          >
            {DEVICE_TYPES.map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <span className="control detail-role detail-device-type">
          <span className="control-label">Type</span>
          <span className="detail-role-text">{deviceTypeLabel(deviceType)}</span>
        </span>
      ))}

    {/* Which domain this machine is filed under. A select rather than a
        dialog: it is one field with a known set of values, and the change
        saves on pick - there is nothing here worth a Save button. Not for a
        network device, which has no domain: the network side is seen whole
        by the accounts that see it, and the API refuses one. */}
    {!deviceType && (
    <GatedAction gated={!canWrite}>
      <label className="control detail-domain">
        <span className="control-label">Domain</span>
        <select name="domain"
          value={server.domain || ''}
          onChange={(e) => attempt(onDomainChange(server, e.target.value))}
          disabled={domains.length === 0}
          aria-label="Domain"
          title={
            domains.length === 0
              ? 'No domains yet — create one from the fleet toolbar'
              : 'Which domain this server belongs to'
          }
        >
          <option value="">No domain</option>
          {domains.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </label>
    </GatedAction>
    )}

    {/* Which machine in the fleet this one runs inside, if any - a WSL
        distribution's Windows laptop, a guest's Hyper-V host. That cannot
        be read from inside the guest, so it is asked here; what KIND of
        machine it is (hardware, a VM, WSL) is never asked - the firmware
        and the kernel say (metrics.js platformOf), and the answer shows
        as the mark beside the name. Saves on pick, like Domain. Host
        candidates are every other live machine that does not itself run
        on this one, so a loop cannot be picked. */}
    <GatedAction gated={!canWrite}>
      <div className="control detail-domain detail-runs-on-control" role="group" aria-label="Runs on">
        <span className="control-label" aria-hidden="true">
          Runs on
        </span>
        <select name="host"
          value={server.host?.id || ''}
          onChange={(e) => attempt(onHostChange(server, e.target.value))}
          aria-label="Runs on: host machine"
          title="The machine this one runs inside, if any - its outage then explains this one's"
        >
          <option value="">No host machine</option>
          {fleet
            .filter((s) => s.id !== server.id && s.host_id !== server.id && s.state !== 'trashed')
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
        </select>
      </div>
    </GatedAction>

    {/* What the machine is for, which picks the lines its CPU, memory
        and disk are judged by (lib/thresholds.js) - the stat cards below
        and its alerts both. Saves on pick, like the two above. A network
        device has no role to choose; a viewer is told the role only when
        it is not the default, which says nothing. */}
    {server.os !== 'network' &&
      (canWrite ? (
        <label className="control detail-domain detail-role">
          <span className="control-label">Role</span>
          <select name="role"
            value={server.role || 'general'}
            onChange={(e) => attempt(onRoleChange?.(server, e.target.value))}
            aria-label="Role"
            title="What this server is for - it decides the lines its alerts fire at"
          >
            {ROLES.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
      ) : server.role && server.role !== 'general' ? (
        <span className="control detail-role">
          <span className="control-label">Role</span>
          <span className="detail-role-text">{roleLabel(server.role)}</span>
        </span>
      ) : null)}
    </div>
  )
}
