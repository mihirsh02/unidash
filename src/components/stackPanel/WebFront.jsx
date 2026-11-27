import { formatDateTime, formatDuration } from '../../lib/format'
import { restarts, shown } from './format'
import { Row, Service } from './Service'

/**
 * nginx, which serves this page and terminates TLS. What it knows
 * about itself comes through its status port (web-status.sh): when
 * it started, and when the certificate it is serving runs out.
 */
export default function WebFront({ p, now }) {
  return (
    <Service
      name="Web front"
      up={p.webUptime != null}
      version={null}
      note="Not scraped. The page is being served, so nginx is up; its status port is not answering Prometheus."
    >
      <Row label="Uptime" value={shown(p.webUptime, formatDuration)} />
      <Row
        label="Certificate"
        value={
          p.certExpiry == null
            ? '—'
            : `${p.certMounted != null ? 'expires' : 'self-signed fallback, expires'} ${formatDateTime(p.certExpiry * 1000)}` +
              ` (${Math.floor((p.certExpiry - now) / 86400)} days)`
        }
        tone={
          p.certExpiry == null
            ? null
            : (p.certExpiry - now) / 86400 < 7
              ? 'crit'
              : (p.certExpiry - now) / 86400 < 30 || p.certMounted == null
                ? 'warn'
                : 'ok'
        }
      />
      <Row label="Restarts (1h)" {...restarts(p.restartsWeb)} />
    </Service>
  )
}
