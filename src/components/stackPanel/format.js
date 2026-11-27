// How the Monitoring stack tab (StackPanel.jsx) writes its figures.

import { formatRelative } from '../../lib/format'

/** "1.2k", "9,289", "467/s" - compact figures for the stat rows. */
export const compact = (n) =>
  n == null || !Number.isFinite(n) ? '—' : n >= 100000 ? `${(n / 1000).toFixed(0)}k` : Math.round(n).toLocaleString()

/** `format(v)`, or a dash when there is no reading. */
export const shown = (v, format) => (v == null ? '—' : format(v))

/** "none" / "1" / "3" restarts in the hour; from two the row turns amber, as the rule does. */
export const restarts = (n) => ({ value: n == null ? '—' : n === 0 ? 'none' : String(n), tone: n > 2 ? 'crit' : n >= 2 ? 'warn' : null })

/** "2h 14m ago" for a Unix-seconds stamp. */
export const ago = (ts, now) => (ts == null ? '—' : formatRelative(Math.max(0, now - ts)))
