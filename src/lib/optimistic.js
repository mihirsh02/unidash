// ---------------------------------------------------------------------------
// Edits shown ahead of the API, and taken back one at a time
// ---------------------------------------------------------------------------
// Out of useInventory so the rules can be tested without React.
//
// Each server id holds a LIST of edits, oldest first, each with its own token:
//
//   { [id]: [{ token, fields }, { token, deleted: true }, ...] }
//
// It used to hold one edit per server, and a second edit replaced the first.
// Rename a machine and then change its domain before the rename had come back,
// and the name flickered back to the old one until the next read - and if the
// domain change was then refused, rolling it back threw the rename away too.
// Now the edits are layered field by field, each one settles on its own when
// the inventory agrees with it, and a refusal takes back only its own layer.
//
// Agreeing is not the only way an edit settles. The page guesses what the API
// will store, and the guess is not always what it stores: the API orders a
// machine's addresses by which answered last, so the address list the page
// guessed never matched what came back, and the edit stayed pinned over the
// real data until a reload. So an edit also settles on the first inventory
// read sent AFTER its request succeeded - by then the server has had its say,
// and what it says wins - and, failing that, after EDIT_LIMIT_MS whatever has
// happened. The page is a guess for one round trip, never for longer.
// ---------------------------------------------------------------------------

/**
 * How long an edit may be shown ahead of the API at most. Long enough for a
 * slow write and the read after it; short enough that a guess the server
 * never confirms is not on screen for the rest of the session.
 */
export const EDIT_LIMIT_MS = 30_000

/**
 * Add one edit for `id`. `edit` is `{ fields }` or `{ deleted: true }`. `at`
 * is when it was made, for EDIT_LIMIT_MS.
 */
export function addEdit(edits, id, token, edit, at = Date.now()) {
  return { ...edits, [id]: [...(edits[id] || []), { ...edit, token, at }] }
}

/**
 * Record that one edit's request succeeded, and which inventory read will be
 * the first to have been sent after it (`ack`, the reload key it bumped to).
 * An answer to that read or a later one settles the edit - see settleEdits.
 */
export function ackEdit(edits, id, token, ack) {
  const list = edits[id]
  if (!list || !list.some((e) => e.token === token)) return edits
  return { ...edits, [id]: list.map((e) => (e.token === token ? { ...e, ack } : e)) }
}

/** Take back exactly one edit, leaving any others on the same server. */
export function removeEdit(edits, id, token) {
  const list = edits[id]
  if (!list) return edits
  const rest = list.filter((e) => e.token !== token)
  if (rest.length === list.length) return edits
  const next = { ...edits }
  if (rest.length) next[id] = rest
  else delete next[id]
  return next
}

/** The fetched rows with every pending edit laid over them, oldest first. */
export function applyEdits(rows, edits) {
  if (!Object.keys(edits).length) return rows
  const out = []
  for (const row of rows) {
    const list = edits[row.id]
    if (!list) {
      out.push(row)
      continue
    }
    if (list.some((e) => e.deleted)) continue
    out.push(list.reduce((acc, e) => ({ ...acc, ...e.fields }), row))
  }
  return out
}

/**
 * Drop every edit that has settled. Returns `edits` itself when nothing
 * settled, so a caller using it in a state updater does not re-render for
 * nothing. An edit settles when any of these holds:
 *
 *   the fetched rows agree with it           the guess was right
 *   `answeredFor` >= its `ack`               the server has answered since
 *                                            the write, and its answer wins
 *   `now` - its `at` >= `limitMs`             it has been a guess for too long
 *
 * An older edit whose every field a NEWER settled edit also set goes with it:
 * rename to "a" and then to "b", and once the inventory says "b" the "a"
 * layer can never agree again - left behind, it would resurface the moment
 * "b" was retired.
 *
 * @param agrees  (field, actual, expected) -> boolean
 */
export function settleEdits(edits, rows, agrees, { answeredFor = null, now = null, limitMs = EDIT_LIMIT_MS } = {}) {
  let changed = false
  const next = {}
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const [id, list] of Object.entries(edits)) {
    const row = byId.get(id)
    const settledFields = new Set()
    const keep = new Array(list.length)
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const e = list[i]
      const fields = Object.keys(e.fields || {})
      const answered = e.ack != null && answeredFor != null && answeredFor >= e.ack
      const expired = now != null && e.at != null && now - e.at >= limitMs
      let settled =
        answered ||
        expired ||
        (e.deleted ? !row : Boolean(row) && fields.every((k) => agrees(k, row[k], e.fields[k])))
      if (settled) fields.forEach((k) => settledFields.add(k))
      else if (!e.deleted && fields.length && fields.every((k) => settledFields.has(k))) settled = true
      if (settled) changed = true
      keep[i] = !settled
    }
    const rest = list.filter((_, i) => keep[i])
    if (rest.length) next[id] = rest
  }
  return changed ? next : edits
}
