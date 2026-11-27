import { sendDigest, sendMonthlyReport } from '../lib/diagnostics'
import ActionDock, { ActionGroup } from './ActionDock'
import DigestAction from './DigestAction'
import FleetExport from './FleetExport'

/**
 * The overviews' actions, behind the same round button as a server page's
 * (ActionDock.jsx): the fleet as a workbook, and - for a Super Admin - the
 * weekly digest and the monthly report sent to Cliq now. This is the one
 * place each of them is offered.
 *
 * Signed in, or no button at all: a signed-out wall has nothing to ask.
 *
 * @param fleet         the side's live machines, for the export
 * @param domainFilter  the toolbar's domain, which the export follows
 * @param network       the network side: every device, no domain
 * @param canSend       may send the digest and the report (the API's
 *                      require_admin agrees)
 */
export default function FleetActions({ fleet, domains, domainFilter, network = false, authenticated, canSend }) {
  if (!authenticated) return null
  return (
    <ActionDock label={network ? 'Network actions' : 'Fleet actions'} kind="overview">
      <ActionGroup title="Export">
        <div className="detail-exports">
          <FleetExport fleet={fleet} domains={domains} domainFilter={domainFilter} network={network} />
        </div>
      </ActionGroup>
      {canSend && (
        <ActionGroup title="Send to Cliq now">
          <div className="detail-exports">
            <DigestAction label="Weekly digest" send={sendDigest} />
            <DigestAction label="Monthly report" send={sendMonthlyReport} />
          </div>
        </ActionGroup>
      )}
    </ActionDock>
  )
}
