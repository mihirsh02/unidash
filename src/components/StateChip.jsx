import { STATUS_TEXT, isParked, stateLabel } from '../lib/fleet'

/**
 * A parked machine's state beside its name - "Inactive", "Pending approval" -
 * drawn the way its card in the Servers panel draws it, so every other list
 * that names the machine says the same thing in the same look.
 *
 * Nothing at all for an active machine, or for a row whose machine is not
 * known: the fleet proper's rows are exactly what they were. The scrape
 * status stays on the title, as on the card - an inactive machine is still
 * scraped, it just is not an alarm.
 */
export default function StateChip({ server }) {
  if (!server || !isParked(server)) return null
  const scrape = STATUS_TEXT[server.status]
  return (
    <span className="server-status status-parked" title={scrape ? `Scrape status: ${scrape}` : undefined}>
      <span className="status-dot dot-parked" />
      {stateLabel(server)}
    </span>
  )
}
