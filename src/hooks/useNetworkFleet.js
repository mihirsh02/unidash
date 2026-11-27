import { useMemo } from 'react'
import { DIALECTS } from '../metrics.js'
import { LINK_QUERIES, PORT_QUERIES, PORT_QUERIES_EVERY_MS, typeQueries } from '../lib/networkFleet.js'
import { useQueryMany } from './usePrometheus.js'

/**
 * What the network overview asks Prometheus beyond the fleet batch: every
 * device's ports, and the readings of the types whose summary is not their
 * ports (lib/networkFleet.js). Two requests however large the fleet - the
 * links and the type readings on the refresh clock, the port lists once a
 * minute - and none at all while there is no device to ask about.
 *
 * @param enabled  whether the page has any network device
 * @param types    the type keys that have a device (lib/side.js typeGroups)
 * @returns {{ links, ports, readings, asked }} `links` and `ports` are
 *          useQueryMany results; `asked` the type queries by key, so a panel
 *          can tell a role this build lacks from one that answered nothing
 */
export default function useNetworkFleet(enabled, types) {
  const typesKey = types.join(',')
  const asked = useMemo(
    () => (enabled ? typeQueries(DIALECTS.network, typesKey ? typesKey.split(',') : []) : {}),
    [enabled, typesKey]
  )
  // One request on the refresh clock for the links and the readings: every
  // request is a write against the API's rate limit, and these change at the
  // same pace.
  const links = useQueryMany(enabled ? { ...LINK_QUERIES, ...asked } : {})
  const ports = useQueryMany(enabled ? PORT_QUERIES : {}, null, PORT_QUERIES_EVERY_MS)
  return { links, ports, readings: links, asked }
}
