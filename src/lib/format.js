// ---------------------------------------------------------------------------
// Formatting helpers shared by the dashboard widgets
// ---------------------------------------------------------------------------

/** How each unit is written, by formatValue. */
const UNITS = {
  percent: (v) => `${v.toFixed(1)}%`,
  bytes: formatBytes,
  'bytes/sec': (v) => `${formatBytes(v)}/s`,
  // Network interfaces, whose speeds are quoted in bits.
  'bits/sec': formatBits,
  count: (v) => v.toLocaleString(),
  seconds: formatDuration,
  // Prometheus `up`: 1 = scrape succeeded.
  updown: (v) => (v >= 1 ? 'Up' : 'Down'),
  // Whole degrees: sensors are rarely accurate to better than that, and a
  // decimal point implies a precision the reading does not have. The
  // exception is a reading below one degree, which keeps its decimal -
  // rounding 0.2 to "0" reports a sensor that answered as one that did not,
  // and "nothing" and "nearly nothing" must not look alike.
  celsius: formatCelsius,
  raw: (v) => v.toFixed(2),
}

export function formatCelsius(value) {
  const v = Number(value)
  if (!Number.isFinite(v)) return '—'
  return Math.abs(v) < 1 && v !== 0 ? `${v.toFixed(1)}°C` : `${v.toFixed(0)}°C`
}

export function formatValue(value, unit = 'raw') {
  if (value == null || Number.isNaN(value)) return '—'
  return (UNITS[unit] || UNITS.raw)(Number(value))
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const i = Math.floor(Math.log(Math.abs(bytes)) / Math.log(1024))
  const value = bytes / Math.pow(1024, i)
  const decimals = value >= 10 || i === 0 ? 1 : 2
  return `${value.toFixed(decimals)} ${units[i]}`
}

/**
 * Bits a second in the units links are sold in: "940 Mb/s", "1.2 Gb/s".
 * Powers of 1000, not 1024 - a gigabit port is 10^9 bits.
 */
export function formatBits(bps) {
  const v = Number(bps)
  if (bps == null || !Number.isFinite(v)) return '—'
  if (v === 0) return '0 b/s'
  const units = ['b/s', 'kb/s', 'Mb/s', 'Gb/s', 'Tb/s']
  const i = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log10(Math.abs(v)) / 3)))
  const scaled = v / 1000 ** i
  const text = scaled >= 100 || i === 0 ? scaled.toFixed(0) : scaled.toFixed(scaled >= 10 ? 1 : 2)
  // "1 Gb/s", not "1.00 Gb/s": a link speed is a round number.
  return `${text.includes('.') ? text.replace(/\.?0+$/, '') : text} ${units[i]}`
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '—'
  // Latency lives below a second, so rounding to whole seconds here would
  // render every P99 as "0s". Uptime uses the same helper at the other end
  // of the scale, hence the full ms -> days range.
  if (seconds === 0) return '0s'
  if (seconds < 1) return `${(seconds * 1000).toFixed(seconds < 0.01 ? 1 : 0)}ms`
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const parts = []
  if (days) parts.push(`${days}d`)
  if (hours) parts.push(`${hours}h`)
  if (minutes) parts.push(`${minutes}m`)
  return parts.join(' ')
}

export function formatAxis(value, unit = 'raw') {
  const v = Number(value)
  if (unit === 'bytes' || unit === 'bytes/sec') return formatBytes(v)
  if (unit === 'bits/sec') return formatBits(v)
  if (unit === 'seconds') return formatDuration(v)
  if (unit === 'celsius') return Math.abs(v) < 1 && v !== 0 ? `${v.toFixed(1)}°` : `${v.toFixed(0)}°`
  if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(0)}k`
  if (Math.abs(v) >= 10) return v.toFixed(0)
  return v.toFixed(1)
}

export function formatTime(ts) {
  const d = new Date(ts)
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/** `YYYY-MM-DD HH:MM:SS` in UTC - sorts like ISO 8601, reads like a time. */
export function utc(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return ''
  return new Date(Number(ms)).toISOString().slice(0, 19).replace('T', ' ')
}

/** A calendar date, e.g. "1 Oct 2026" - for things only known to the day. */
export function formatDate(ts) {
  return new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })
}

export function formatDateTime(ts) {
  const d = new Date(ts)
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatRelative(seconds) {
  // Days past the first one. A host gone since the weekend read "144h 3m
  // ago", which nobody reads as six days without doing the sum.
  if (seconds >= 86400) {
    const d = Math.floor(seconds / 86400)
    const h = Math.floor((seconds % 86400) / 3600)
    return h ? `${d}d ${h}h ago` : `${d}d ago`
  }
  if (seconds > 3600) {
    const h = Math.floor(seconds / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    return `${h}h ${m}m ago`
  }
  if (seconds > 60) return `${Math.floor(seconds / 60)}m ago`
  return `${Math.max(0, Math.round(seconds))}s ago`
}

/**
 * Compare a value against a { operator, value } threshold pair. Only
 * thresholdStatus below reads it, so it stays module-private.
 */
function breaches(value, threshold) {
  if (!threshold || value == null || !Number.isFinite(value)) return false
  return threshold.operator === '<' ? value < threshold.value : value > threshold.value
}

/**
 * 'crit' | 'warn' | 'ok' for a value against `{ warn, crit }` ceilings, or
 * null with no value or no thresholds. The one rule behind every coloured
 * ring, bar and readout: THRESHOLDS for percentages, TEMPERATURE_THRESHOLDS
 * per part for degrees.
 */
export function levelFor(value, thresholds) {
  if (!thresholds || value == null || !Number.isFinite(value)) return null
  if (value >= thresholds.crit) return 'crit'
  if (value >= thresholds.warn) return 'warn'
  return 'ok'
}

/**
 * Bar width for a temperature, as a percentage string. Scaled so the critical
 * line sits at the same place in every row: a disk at 60°C and a CPU at 90°C
 * are both "at the line", and the bars say so even though the numbers differ.
 */
export function temperatureFill(value, thresholds) {
  const ceiling = thresholds ? thresholds.crit * 1.15 : 100
  return `${Math.min(100, Math.max(0, (value / ceiling) * 100))}%`
}

/** 'crit' | 'warn' | 'ok' for a stat card carrying optional thresholds. */
export function thresholdStatus(value, { warn, crit } = {}) {
  if (value == null || !Number.isFinite(value)) return null
  if (breaches(value, crit)) return 'crit'
  if (breaches(value, warn)) return 'warn'
  return 'ok'
}

// Simple hashing used to pick a stable colour for ad-hoc query series.
export function colorForLabel(label) {
  let h = 0
  for (let i = 0; i < label.length; i += 1) {
    h = (h * 31 + label.charCodeAt(i)) >>> 0
  }
  const palette = ['#3fd68b', '#5aa9ff', '#ffb454', '#e7656e', '#c792ea', '#7fdbca']
  return palette[h % palette.length]
}
