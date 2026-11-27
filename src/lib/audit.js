// ---------------------------------------------------------------------------
// The audit log viewer's logic: filters into a query, detail into words
// ---------------------------------------------------------------------------
// GET /api/audit (backend/app/api/admin.py) has recorded every privileged
// change since the database arrived; components/AuditLog.jsx reads it.
// What the dialog needs that is not drawing lives here, where node:test can
// reach it without a DOM: which time ranges it offers, how the filters become
// the route's query, and how a row's `detail` object reads in a table cell
// and a spreadsheet cell alike.
// ---------------------------------------------------------------------------

import { accountRoleLabel, isAccountRole } from './accountRoles.js'

/** Rows a page; the Older / Newer buttons move by this much. */
export const AUDIT_PAGE_SIZE = 15

/** The time range filter. The log holds 30 days at most, so 30 days is all of it. */
export const AUDIT_RANGES = [
  { id: '24h', label: 'Last 24 hours', hours: 24 },
  { id: '7d', label: 'Last 7 days', hours: 24 * 7 },
  { id: '30d', label: 'Last 30 days', hours: 24 * 30 },
]

export const DEFAULT_AUDIT_FILTERS = { actor: '', action: '', range: '7d' }

/** The `since` for a range, as the ISO time the route takes; null for "all". */
function sinceFor(rangeId, now) {
  const range = AUDIT_RANGES.find((r) => r.id === rangeId)
  if (!range?.hours) return null
  return new Date(now - range.hours * 3600_000).toISOString()
}

/**
 * The filters and a page as /api/audit's query: { limit, offset, actor,
 * action, since }, with the empty ones left out. Actor and action are
 * trimmed; the route matches them exactly (an action ending in `*` is a
 * family, `user.*`).
 */
export function auditQuery({ actor = '', action = '', range = '30d' } = {}, { offset = 0, limit = AUDIT_PAGE_SIZE, now }) {
  const query = { limit, offset }
  if (actor.trim()) query.actor = actor.trim()
  if (action.trim()) query.action = action.trim()
  const since = sinceFor(range, now)
  if (since) query.since = since
  return query
}

/**
 * The action families grouped into what people look for. An action's family
 * is the part before its first dot (`user.created` is `user`). A family not
 * listed here - one added after this list - is Other, so it is still offered.
 */
export const AUDIT_CATEGORIES = [
  { id: 'accounts', label: 'Accounts', families: ['user', 'users', 'login'] },
  { id: 'servers', label: 'Servers & agents', families: ['server', 'servers', 'network', 'agent'] },
  { id: 'domains', label: 'Domains', families: ['domain', 'domains'] },
  { id: 'alerts', label: 'Alerts & maintenance', families: ['alert', 'maintenance'] },
  { id: 'notifications', label: 'Notifications', families: ['cliq', 'digest', 'monthly_report'] },
]
const OTHER_CATEGORY = { id: 'other', label: 'Other', families: [] }

/** The category an action belongs to. */
export function auditCategory(action) {
  const family = String(action || '').split('.')[0]
  return AUDIT_CATEGORIES.find((c) => c.families.includes(family)) || OTHER_CATEGORY
}

/** The `action` filter that selects a whole category: its families, any of them. */
export const categoryFilter = (category) => category.families.map((f) => `${f}.*`).join(',')

/**
 * The log's action names under their categories, in AUDIT_CATEGORIES' order
 * with Other last, each category's names sorted; categories with none left out.
 */
export function groupActions(actions) {
  return [...AUDIT_CATEGORIES, OTHER_CATEGORY]
    .map((category) => ({
      category,
      actions: actions.filter((a) => auditCategory(a).id === category.id).sort(),
    }))
    .filter((group) => group.actions.length)
}

/** One value of a detail object, compactly: lists joined, objects as JSON. */
function valueText(value) {
  if (value == null) return '—'
  if (Array.isArray(value)) return value.length ? value.map(valueText).join(', ') : 'none'
  if (typeof value === 'object') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  return String(value)
}

/**
 * `detail` as [key, text] pairs, in the order it was written.
 *
 * An account's role is written as its id - `side_admin` - and read here as
 * the Users list names it, with the side it was written beside: "Server
 * admin", "Network admin". Only an account role: a server's role (general,
 * database, ...) is written under the same key by the inventory's entries
 * and is left as it is.
 */
export function detailPairs(detail) {
  if (detail == null) return []
  if (typeof detail !== 'object' || Array.isArray(detail)) return [['', valueText(detail)]]
  return Object.entries(detail).map(([key, value]) =>
    key === 'role' && isAccountRole(value)
      ? [key, accountRoleLabel(value, detail.side)]
      : [key, valueText(value)]
  )
}

/** `detail` as one line - "role: viewer · domains: a, b" - for a spreadsheet cell. */
export const detailText = (detail) =>
  detailPairs(detail)
    .map(([key, text]) => (key ? `${key}: ${text}` : text))
    .join(' · ')

/** What the filters say, in words, for the export's heading. */
export function filtersText({ actor = '', action = '', range = '30d' } = {}) {
  const parts = [AUDIT_RANGES.find((r) => r.id === range)?.label || 'All']
  if (actor.trim()) parts.push(`actor ${actor.trim()}`)
  if (action.trim()) {
    // A whole category reads as its name, not as the families it stands for.
    const category = AUDIT_CATEGORIES.find((c) => categoryFilter(c) === action.trim())
    parts.push(category ? `${category.label.toLowerCase()} actions` : `action ${action.trim()}`)
  }
  return parts.join(' · ')
}

/** At most this many rows go into an export: five of the route's largest pages. */
export const EXPORT_MAX_ROWS = 5000

/**
 * Every row the filters select, newest first, read a page of 1000 at a
 * time, up to EXPORT_MAX_ROWS. `fetchPage(query, signal)` is fetchAudit.
 * Returns { entries, total } - total is what the log holds, which can be
 * more than was read.
 */
export async function fetchAllAudit(fetchPage, filters, { now, signal }) {
  const entries = []
  let total = 0
  for (let offset = 0; offset < EXPORT_MAX_ROWS; offset += 1000) {
    const page = await fetchPage(auditQuery(filters, { offset, limit: 1000, now }), signal)
    total = page.total ?? 0
    entries.push(...(page.entries || []))
    if (!page.entries?.length || entries.length >= total) break
  }
  return { entries: entries.slice(0, EXPORT_MAX_ROWS), total }
}
