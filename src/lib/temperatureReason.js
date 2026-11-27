/**
 * Why a Temperatures panel has nothing to show, in unidash-agent's own words:
 * which sources it tried (unidash_temperature_source_info) and what the BMC
 * said (unidash_ipmi_status). Rows are told apart by their labels - the
 * per-machine aggregation upstream drops __name__. null when the agent has
 * not said.
 */
export function noReadingsReason(health = []) {
  const source = health.find((r) => r.metric.library)?.metric
  const ipmi = health.find((r) => r.metric.state)?.metric
  if (!source && !ipmi) return null
  const parts = []
  if (source?.sources) parts.push(`Sources that answered: ${source.sources}.`)
  if (ipmi?.state === 'error') parts.push(`The BMC could not be read: ${ipmi.reason}.`)
  else if (ipmi?.state === 'no_sensors') parts.push('The BMC lists no temperature sensors.')
  else if (source?.note) parts.push(`${source.note[0].toUpperCase()}${source.note.slice(1)}.`)
  // Only a Windows agent reports the BMC; this is about its drives.
  if (ipmi) parts.push('Drives behind a RAID controller report to the BMC, not to Windows.')
  return parts.join(' ')
}
