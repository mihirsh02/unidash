import { TIME_RANGES } from '../config'
import { buildIncidentPdf, incidentFileName } from '../lib/incident.js'
import { buildServerWorkbook } from '../lib/workbook.js'
import ExportButton from './ExportButton'

/** This server's page, as a link the workbook can carry - http(s) only. */
function pageLink(server) {
  const { origin, pathname, protocol } = window.location
  return /^https?:$/.test(protocol) ? `${origin}${pathname}#/server/${encodeURIComponent(server.id)}` : null
}

/**
 * "Export data" on a server's detail page: the whole page as an Excel
 * workbook, a sheet per part of it - see lib/workbook.js for what goes in.
 * Built in the browser from the same queries the page runs, so it needs no
 * new endpoint and shows exactly what the page would at this second, with
 * the charts and activity over the range picked from its menu. A down host exports its last known
 * readings, as the page shows them. The writer is its own chunk, fetched on
 * the first press.
 */
export function ExportReport({ server, asOf = null }) {
  return (
    <ExportButton
      revokeMs={1000}
      command="export-data"
      ranges={TIME_RANGES}
      title="Download everything on this page as an Excel workbook: overview, specifications, partitions, readings, temperatures, services, updates, alerts, activity, a month of alert history, addresses and the charts' history over the range you pick"
      build={(signal, _progress, minutes) =>
        buildServerWorkbook(server, { asOf, rangeMinutes: minutes, signal, link: pageLink(server) })
      }
    />
  )
}

const INCIDENT_LABELS = { idle: 'Incident PDF', busy: 'Building…', done: 'Saved', failed: 'Export failed' }

/**
 * "Incident PDF" on the detail page of a server that is down.
 *
 * Only rendered for a host whose scrape is failing: the report's whole subject
 * is an outage, and for a healthy machine there is nothing to report on. The
 * workbook export beside it is the one that answers "what is the state of this
 * machine" and stays available either way.
 *
 * jsPDF is reached through a dynamic import inside buildIncidentPdf, so the
 * library is a chunk of its own that arrives the first time somebody presses
 * this - the wall's first paint never pays for it.
 */
export function ExportIncident({ server }) {
  return (
    <ExportButton
      labels={INCIDENT_LABELS}
      revokeMs={0}
      command="incident-pdf"
      title="Download an incident report: when this host stopped answering, what the scrape error says, and the CPU, memory and disk readings running up to the outage"
      build={async (signal) => ({
        blob: await buildIncidentPdf(server, { signal }),
        name: incidentFileName(server),
      })}
    />
  )
}
