// ---------------------------------------------------------------------------
// The line each server is judged against
// ---------------------------------------------------------------------------
// The API sends every row its `effective_thresholds` - its role's defaults,
// replaced metric by metric by its own overrides (backend/app/thresholds.py) -
// and the alert rules compare against the same figures, published as
// unidash_threshold. So the cards, the stat panels and the export colour by
// the row's own figures, and fall back to the fixed THRESHOLDS in config.js
// only for a row that carries none.
//
// The role table is mirrored here for what the page has to know BEFORE the
// API answers: the placeholders in the thresholds editor, and the figures an
// optimistic role change shows until the refetched row arrives. The backend's
// table is the source; backend/tests/test_thresholds.py reads this one and
// fails if the two differ.
// ---------------------------------------------------------------------------

import { THRESHOLDS } from '../config.js'

/** What a machine can be for, in the order the select offers them. */
export const ROLES = [
  { id: 'general', label: 'General' },
  { id: 'database', label: 'Database' },
  { id: 'file', label: 'File / backup' },
  { id: 'web', label: 'Web' },
]

/** The metrics a line can be set for, in the order they are shown. */
export const METRICS = [
  { id: 'cpu', label: 'CPU' },
  { id: 'memory', label: 'Memory' },
  { id: 'disk', label: 'Disk' },
]

export const ROLE_DEFAULTS = {
  general: {
    cpu: { warn: 80, crit: 95 },
    memory: { warn: 80, crit: 95 },
    disk: { warn: 85, crit: 95 },
  },
  database: {
    cpu: { warn: 85, crit: 95 },
    memory: { warn: 95, crit: 98 },
    disk: { warn: 85, crit: 95 },
  },
  file: {
    cpu: { warn: 80, crit: 95 },
    memory: { warn: 85, crit: 95 },
    disk: { warn: 92, crit: 97 },
  },
  web: {
    cpu: { warn: 85, crit: 95 },
    memory: { warn: 80, crit: 95 },
    disk: { warn: 85, crit: 95 },
  },
}

export const roleLabel = (role) => ROLES.find((r) => r.id === role)?.label || ROLES[0].label

/** A role's own lines; an unknown or missing role reads as general, as it does in the API. */
export function roleDefaults(role) {
  return ROLE_DEFAULTS[role] || ROLE_DEFAULTS.general
}

const isPair = (p) => !!p && Number.isFinite(p.warn) && Number.isFinite(p.crit)

/**
 * The backend's `thresholds.effective`: a role's lines with the row's own
 * overrides laid over them, whole metric by whole metric.
 */
export function resolveThresholds(role, overrides) {
  const base = roleDefaults(role)
  const out = {}
  for (const { id } of METRICS) {
    const own = overrides?.[id]
    out[id] = isPair(own) ? { warn: own.warn, crit: own.crit } : { ...base[id] }
  }
  return out
}

/**
 * `{ warn, crit }` for one metric of one row: the row's effective thresholds
 * when it carries them, the fixed THRESHOLDS otherwise.
 */
export function thresholdsFor(server, metric) {
  const own = server?.effective_thresholds?.[metric]
  return isPair(own) ? own : THRESHOLDS[metric]
}

/**
 * The editor's form, `{ cpu: { warn: '90', crit: '' }, ... }` as typed, as
 * what the API is sent: the `thresholds` object, or null for "none of its
 * own", and the per-metric complaints. The same rules the API applies
 * (models.ThresholdLevel): 0-100, warn below crit. A metric left blank is
 * the role's; one with only one line typed takes the other from the role,
 * because the API keeps a metric's two lines together.
 */
export function parseOverrides(form, role) {
  const base = roleDefaults(role)
  const errors = {}
  const value = {}
  let any = false
  for (const { id, label } of METRICS) {
    const entry = form?.[id] || {}
    const typed = { warn: String(entry.warn ?? '').trim(), crit: String(entry.crit ?? '').trim() }
    if (!typed.warn && !typed.crit) {
      value[id] = null
      continue
    }
    const pair = {
      warn: typed.warn ? Number(typed.warn) : base[id].warn,
      crit: typed.crit ? Number(typed.crit) : base[id].crit,
    }
    if (![pair.warn, pair.crit].every((n) => Number.isFinite(n) && n >= 0 && n <= 100)) {
      errors[id] = `${label}: each line is a percentage from 0 to 100`
    } else if (pair.warn >= pair.crit) {
      errors[id] = `${label}: the warning line must be below the critical one`
    }
    value[id] = pair
    any = true
  }
  return { value: any ? value : null, errors }
}

/** A row's own overrides as the editor's form: strings, blank where it has none. */
export function formOf(overrides) {
  const form = {}
  for (const { id } of METRICS) {
    const own = overrides?.[id]
    form[id] = isPair(own) ? { warn: String(own.warn), crit: String(own.crit) } : { warn: '', crit: '' }
  }
  return form
}
