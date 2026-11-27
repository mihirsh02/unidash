import { TIME_RANGES } from '../config'
import { filterByDomain } from '../lib/fleet'
import ExportButton from './ExportButton'

/** What the export covers, as its title and file name say it. */
function exportScope(domainFilter, domains, network = false) {
  // Network devices have no domain: the network side's export is all of them.
  if (network) return 'All devices'
  if (domainFilter === 'all') return 'All domains'
  if (domainFilter === 'none') return 'No domain'
  return domains.find((d) => d.id === domainFilter)?.name || 'Domain'
}

/**
 * "Export data" in the overviews' action ball: every server as one Excel
 * workbook - see lib/fleetWorkbook.js for the sheets. The whole fleet, or the domain the
 * toolbar is filtered to; search and "only unhealthy" narrow the grid, not
 * the report, which is meant to be the fleet's whole picture.
 *
 * The workbook code arrives on the first press, as its own chunk: the ball is
 * on the first paint, and nobody pays for an export they do not make. The
 * busy label shows its progress: a fleet is a few requests of 32 questions.
 */
export default function FleetExport({ fleet, domains = [], domainFilter = 'all', network = false }) {
  const servers = filterByDomain(fleet, domainFilter)
  const scope = exportScope(domainFilter, domains, network)
  return (
    <ExportButton
      revokeMs={1000}
      command="fleet-export"
      ranges={TIME_RANGES}
      title={`Download ${servers.length} server${servers.length === 1 ? '' : 's'} (${scope.toLowerCase()}) as an Excel workbook: readings, averages and peaks over the range you pick, specifications, partitions, alerts and availability`}
      build={async (signal, onProgress, rangeMinutes) => {
        const { buildFleetWorkbook } = await import('../lib/fleetWorkbook.js')
        return buildFleetWorkbook(servers, { domains, scope, rangeMinutes, signal, onProgress })
      }}
    />
  )
}
