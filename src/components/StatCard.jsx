import { ActivityIcon, ClockIcon, DiskIcon, GaugeIcon, MemoryIcon } from './Icons'
import { formatValue } from '../lib/format'

// Keyed by the stat ids ServerDetail actually renders.
const ICONS = {
  cpu: GaugeIcon,
  ram: MemoryIcon,
  disk: DiskIcon,
  uptime: ClockIcon,
  up: ActivityIcon,
  default: ActivityIcon,
}

const STATUS_LABEL = { ok: 'ok', warn: 'warning', crit: 'critical' }

// A single metric value card: big number, label, icon, and a threshold-derived
// status badge (ok / warn / crit).
//
// `color` is any CSS colour and lands as the card's --accent, so a token
// (`var(--ok)`) is what callers pass - the colour scheme in theme.css then decides
// the hue, as it does everywhere else. `label` replaces the formatted number
// for a card whose value is a word, such as the server's state.
export default function StatCard({
  id,
  title,
  value,
  label = null,
  unit = 'raw',
  color = 'var(--ok)',
  status,
  error,
  note,
}) {
  const Icon = ICONS[id] || ICONS.default

  return (
    <div className={`stat-card ${status ? `stat-${status}` : ''}`} style={{ '--accent': color }}>
      <div className="stat-icon">
        <Icon />
      </div>
      <div className="stat-body">
        {/* Keyed on whether there is a value yet, so the number mounts fresh
            (and fades in) the first time it appears, and only then. */}
        <div key={value == null || error ? 'empty' : 'value'} className={`stat-value ${value != null && !error ? 'reveal' : ''}`}>
          {error ? '—' : label ?? formatValue(value, unit)}
        </div>
        <div className="stat-title">{title}</div>
        {error && <div className="stat-error">{error}</div>}
        {!error && note && <div className="stat-note">{note}</div>}
      </div>
      {!error && status && status !== 'ok' && (
        <span className={`stat-badge stat-${status}`}>{STATUS_LABEL[status]}</span>
      )}
    </div>
  )
}
