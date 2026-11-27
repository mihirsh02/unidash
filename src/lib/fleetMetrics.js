// ---------------------------------------------------------------------------
// Folding the fleet batch into one entry per server
// ---------------------------------------------------------------------------
// Out of useFleetMetrics so it can be tested without React or a network.
// ---------------------------------------------------------------------------

// What the firmware and the kernel say the machine is. Read for telling a
// WSL distribution or a virtual machine from hardware (metrics.js
// platformOf); everything else on node_dmi_info - serials, UUIDs, dates -
// is left in Prometheus, and useFleetMetrics asks for these labels only.
export const MACHINE_LABELS = [
  'system_vendor',
  'product_name',
  'product_version',
  'product_family',
  'board_vendor',
  'board_name',
  'bios_vendor',
  'bios_version',
  'chassis_vendor',
  'chassis_asset_tag',
  // The Windows agent's textfile names for the same pair.
  'manufacturer',
  'model',
]

// Roles whose rows land under other names. `platform` is two facts in one
// batch member, told apart by their labels: a `release` is the kernel, and
// anything else is the machine's DMI identity.
const FIELDS = { platform: ['kernel', 'machine'] }
const fieldsOf = (role) => FIELDS[role] || [role]

function machineOf(metric) {
  const out = {}
  for (const key of MACHINE_LABELS) if (metric[key]) out[key] = metric[key]
  return out
}

/**
 * server_id -> { up, cpu, memory, disk, uptime, temps: { kind -> °C }, kernel, machine }
 *
 * `rows` maps each role to its normalized instant rows. A role named in
 * `errors` failed on this request: its values are carried over from
 * `previous` - the last fold - rather than dropped, so one bad temperature
 * query does not blank the temperature bars on every card, and one bad `up`
 * query does not turn the whole fleet grey. The roles that answered are
 * always taken fresh.
 *
 * Only when EVERY role failed does this throw: that is the batch as a whole
 * not working, which the caller reports as an error and answers by keeping
 * the last good data.
 *
 * The platform facts are kept even when the member ANSWERED but said nothing
 * about a server. They describe what the machine is, not what it is doing,
 * and they vanish from an instant query a few minutes after the machine
 * stops answering - which is exactly when a card still needs to say "this is
 * a VMware guest" or "this is WSL". Anything the member does say replaces
 * them, so a machine that really changed is shown as it is now.
 */
export function foldFleetMetrics(roles, rows, errors = {}, previous = {}) {
  const failed = roles.filter((role) => errors[role])
  if (roles.length && failed.length === roles.length) throw new Error(errors[failed[0]])

  const byServer = {}
  for (const role of roles) {
    if (errors[role]) continue
    for (const row of rows[role] || []) {
      const key = row.metric?.server_id
      if (!key) continue
      // Built fresh here and never shared, so mutate in place rather than
      // copying the object once per role per server.
      const entry = (byServer[key] ??= {})
      if (role === 'temps') (entry.temps ??= {})[row.metric.kind] = row.value
      else if (role === 'kernel') entry.kernel = row.metric.release
      else if (role === 'platform') {
        if (row.metric.release) entry.kernel = row.metric.release
        else entry.machine = machineOf(row.metric)
      } else entry[role] = row.value
    }
  }

  const sticky = roles.includes('platform') && !errors.platform ? FIELDS.platform : []
  for (const [key, before] of Object.entries(previous || {})) {
    for (const field of [...failed.flatMap(fieldsOf), ...sticky]) {
      if (before?.[field] === undefined) continue
      const entry = (byServer[key] ??= {})
      if (entry[field] === undefined) entry[field] = before[field]
    }
  }
  return byServer
}
