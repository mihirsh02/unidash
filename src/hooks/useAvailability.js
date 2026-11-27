import { useMemo } from 'react'
import { useQueryMany } from './usePrometheus'
import { availabilityQueries, foldAvailability } from '../lib/availability'

// A week's and a month's availability move by a fraction of a percent an
// hour; asking on every refresh tick would be the same two sums over thirty
// days, answered the same, four times a minute.
const EVERY_MS = 60_000

const NONE = {}

/**
 * Availability over 7 and 30 days, as `{ byServer: { id -> { d7, d30 } } }`
 * (lib/availability.js). `serverId` asks about one machine; without it,
 * about every machine the caller may see - the API scopes the queries.
 *
 * Always at now, never at a down host's last-seen moment the way the rest of
 * its page is asked: the outage in progress is exactly what these figures
 * have to include.
 */
export default function useAvailability(serverId = null, enabled = true) {
  const queries = useMemo(() => (enabled ? availabilityQueries(serverId) : NONE), [serverId, enabled])
  const { rows, loading, error } = useQueryMany(queries, null, EVERY_MS)
  const byServer = useMemo(() => foldAvailability((key) => rows(key).data), [rows])
  return { byServer, loading, error }
}
