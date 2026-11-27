// The server page's Status card, as words and a colour.

import { isParked, stateLabel, statusText } from '../../lib/fleet'

/**
 * What the Status card says, and in which colour. It used to be Prometheus's
 * `up` read as a number - so anything that was not up, including a machine
 * never scraped yet and one deliberately parked, was a red "Down". A parked
 * machine says what it was parked as, in the neutral tone the cards use.
 */
export function statusCard(server) {
  if (isParked(server)) return { label: stateLabel(server), color: 'var(--text-faint)' }
  if (server.status === 'up') return { label: 'Up', color: 'var(--ok)' }
  if (server.status === 'down') return { label: 'Down', color: 'var(--crit)' }
  return { label: statusText(server), color: 'var(--text-faint)' }
}
