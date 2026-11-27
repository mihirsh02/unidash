import { roleQueries } from '../../metrics'
import { useQueryMany } from '../../hooks/usePrometheus'
import { CardFigures } from './figures'

/**
 * The three meters as they stood the last time this host answered.
 *
 * Only mounted for a card that is down with a known last-seen moment, so the
 * queries run once - a fixed timestamp is a fixed cache key - and never on the
 * refresh clock. Same dialect queries as the live meters, asked at a different
 * instant, so the numbers are exactly what the card showed before the host
 * disappeared. One batch, not three requests: a morning with a dozen hosts
 * down used to open with thirty-six.
 */
export default function LastKnownMeters({ server }) {
  const q = roleQueries(server)
  const asOf = server.lastSeen

  const { rows } = useQueryMany(
    {
      cpu: q('cpu'),
      memory: q('memory'),
      // diskOverall, not disk, so a card that is down shows the same
      // whole-machine figure its live neighbours show rather than its fullest
      // single volume.
      disk: q('diskOverall'),
      // A network device's ports and uptime (NetworkRings); null, and so not
      // asked, for every other dialect.
      interfacesUp: q('interfacesUp'),
      interfacesDown: q('interfacesDown'),
      uptime: q('interfacesUp') ? q('uptime') : null,
    },
    asOf
  )

  const worst = (key) => {
    const { data } = rows(key)
    return data.length ? Math.max(...data.map((d) => d.value)) : null
  }

  return (
    <CardFigures
      server={{
        os: server.os,
        cpu: worst('cpu'),
        memory: worst('memory'),
        disk: worst('disk'),
        interfacesUp: worst('interfacesUp'),
        interfacesDown: worst('interfacesDown'),
        uptime: worst('uptime'),
        effective_thresholds: server.effective_thresholds,
      }}
      muted
    />
  )
}
