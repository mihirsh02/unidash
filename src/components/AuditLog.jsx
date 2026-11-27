import { useEffect, useRef, useState } from 'react'
import {
  AUDIT_PAGE_SIZE,
  AUDIT_RANGES,
  DEFAULT_AUDIT_FILTERS,
  auditCategory,
  auditQuery,
  categoryFilter,
  detailPairs,
  groupActions,
  fetchAllAudit,
} from '../lib/audit'
import { fetchAudit } from '../lib/diagnostics'
import { formatDateTime } from '../lib/format'
import { buildAuditWorkbook } from '../lib/workbook'
import ExportButton from './ExportButton'

/** The action select's entry for "type one": not an action name, since none has spaces. */
const OTHER = 'other action'

/** Sets an action in under its category in the list: a drop-down list keeps leading no-break spaces. */
const INDENT = String.fromCharCode(0xa0).repeat(4)

/** Every row the filters select, as a workbook - the export, not just this page. */
async function exportAudit(filters, signal) {
  const now = Date.now()
  const { entries, total } = await fetchAllAudit(fetchAudit, filters, { now, signal })
  return buildAuditWorkbook(entries, { generatedAt: now, filters, total })
}

/**
 * Who did what: the audit log, the Super Admin's, as a tab of the admin panel
 * (AdminPage.jsx). It was a dialog of its own once; the admin panel is the
 * only way to it now, so it is only ever a section of that page.
 *
 * Every privileged change has been recorded since the database arrived
 * (GET /api/audit), and reading it back needed curl and a cookie file - the
 * wrong tool at the one moment anybody wants an audit trail, which is while
 * working out what just happened. This is the table the route always implied:
 * newest first, a page at a time, filtered the ways people ask - by who, by
 * what kind of change, over what period - and exported whole for anyone who
 * needs it in a spreadsheet.
 *
 * The two lists (action, period) apply as soon as they change; the two text
 * fields (who, and an action typed by hand) apply on Enter or Apply, so the
 * log is not re-read on every keystroke. Any change of filter goes back to
 * the newest page.
 */
export default function AuditLog() {
  // What the table shows, and what the text fields hold until applied.
  const [applied, setApplied] = useState(DEFAULT_AUDIT_FILTERS)
  const [actorDraft, setActorDraft] = useState('')
  const [actionChoice, setActionChoice] = useState('')
  const [actionDraft, setActionDraft] = useState('')
  const [offset, setOffset] = useState(0)
  // The last answer, and which filters and page it was for: while it is for
  // another, a newer request is on its way. Kept rather than cleared, so the
  // table does not blank out between pages.
  const [answer, setAnswer] = useState({ key: null, body: null, error: null })
  // The action names the log holds, kept from the last answer that had any:
  // a filter that matches nothing still answers with the whole list.
  const [actions, setActions] = useState([])

  const actorRef = useRef(null)
  useEffect(() => {
    actorRef.current?.focus()
  }, [])

  const key = JSON.stringify([applied, offset])
  useEffect(() => {
    const controller = new AbortController()
    const asked = JSON.stringify([applied, offset])
    fetchAudit(auditQuery(applied, { offset, now: Date.now() }), controller.signal)
      .then((body) => {
        setAnswer({ key: asked, body, error: null })
        if (body.actions?.length) setActions(body.actions)
      })
      .catch((err) => {
        if (err.name !== 'AbortError') setAnswer((prev) => ({ ...prev, key: asked, error: err.message }))
      })
    return () => controller.abort()
  }, [applied, offset])
  const loading = answer.key !== key
  const state = { loading, error: loading ? null : answer.error }

  const apply = (next) => {
    setApplied((prev) => ({ ...prev, ...next }))
    setOffset(0)
  }

  const onActionChoice = (value) => {
    setActionChoice(value)
    // "Other" with nothing typed yet is no filter at all, rather than the
    // action chosen before it still applying unseen.
    apply({ action: value === OTHER ? actionDraft : value })
  }

  const submit = (event) => {
    event.preventDefault()
    apply({ actor: actorDraft, ...(actionChoice === OTHER ? { action: actionDraft } : {}) })
  }

  const body = answer.body
  const entries = body?.entries || []
  const total = body?.total ?? 0
  const first = entries.length ? offset + 1 : 0
  const last = offset + entries.length
  const pages = Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE))
  const page = Math.floor(offset / AUDIT_PAGE_SIZE) + 1

  return (
    <section className="admin-embed audit-log" aria-labelledby="audit-title">
      <h2 id="audit-title" className="visually-hidden">
        Audit log
      </h2>
      <div className="modal-body audit-body">
        <form className="audit-filters" onSubmit={submit} aria-label="Filter the audit log">
          <label className="field">
            <span className="field-label">Who</span>
            <input
              ref={actorRef}
              name="audit-actor"
              type="text"
              value={actorDraft}
              onChange={(e) => setActorDraft(e.target.value)}
              placeholder="Any account"
              maxLength={64}
              autoComplete="off"
            />
          </label>
          <label className="field">
            <span className="field-label">Action</span>
            <select name="audit-action" value={actionChoice} onChange={(e) => onActionChoice(e.target.value)}>
              <option value="">Any action</option>
              {/* A category's name is itself the choice for all of it, and its
                  actions follow, indented. Not <optgroup>: a group's label
                  cannot be chosen. Other has no families to ask for, so its
                  name is only a heading. */}
              {groupActions(actions).flatMap(({ category, actions: names }) => [
                <option
                  key={category.id}
                  className="audit-option-category"
                  value={category.families.length ? categoryFilter(category) : `heading ${category.id}`}
                  disabled={!category.families.length}
                >
                  {category.label}
                </option>,
                ...names.map((name) => (
                  <option key={name} value={name}>
                    {`${INDENT}${name}`}
                  </option>
                )),
              ])}
              <option value={OTHER}>Type an action…</option>
            </select>
          </label>
          {actionChoice === OTHER && (
            <label className="field">
              <span className="field-label">Action name</span>
              <input
                name="audit-action-other"
                type="text"
                value={actionDraft}
                onChange={(e) => setActionDraft(e.target.value)}
                placeholder="user.* or login.failed"
                maxLength={64}
                autoComplete="off"
              />
            </label>
          )}
          <label className="field">
            <span className="field-label">When</span>
            <select name="audit-range" value={applied.range} onChange={(e) => apply({ range: e.target.value })}>
              {AUDIT_RANGES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="ghost-btn audit-apply">
            Apply
          </button>
        </form>

        {state.error && (
          <div className="panel-error modal-error" role="alert">
            {state.error}
          </div>
        )}

        <div className="audit-status" role="status">
          {state.loading && !body
            ? 'Loading…'
            : total === 0
              ? 'No entries match these filters.'
              : `${first}–${last} of ${total}, newest first${state.loading ? ' · refreshing…' : ''}`}
        </div>

        {entries.length > 0 && (
          <div className="audit-table-wrap">
            <table className="audit-table">
              <caption className="visually-hidden">Audit log entries, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Who</th>
                  <th scope="col">Category</th>
                  <th scope="col">Action</th>
                  <th scope="col">Subject</th>
                  <th scope="col">Detail</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => {
                  const pairs = detailPairs(e.detail)
                  const category = auditCategory(e.action)
                  return (
                    <tr key={e.id}>
                      <td data-label="When">
                        <time dateTime={e.at} title={e.at}>
                          {e.at ? formatDateTime(Date.parse(e.at)) : '—'}
                        </time>
                      </td>
                      <td data-label="Who">{e.actor || '—'}</td>
                      <td data-label="Category">
                        <span className={`audit-category audit-category--${category.id}`}>{category.label}</span>
                      </td>
                      <td data-label="Action">
                        <code>{e.action}</code>
                      </td>
                      <td data-label="Subject">{e.subject || '—'}</td>
                      <td data-label="Detail">
                        {pairs.length ? (
                          <dl className="audit-detail">
                            {pairs.map(([key, text]) => (
                              <div key={key || 'value'}>
                                {key && <dt>{key}</dt>}
                                <dd>{text}</dd>
                              </div>
                            ))}
                          </dl>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="modal-actions audit-actions">
          <ExportButton
            revokeMs={1000}
            title="Download every entry these filters select (up to 5,000) as an Excel workbook"
            build={(signal) => exportAudit(applied, signal)}
          />
          {/* First and Last as well as one page each way: at fifteen a page,
              a month's log is many pages, and its far end is a common place
              to want to be. */}
          <nav className="audit-pager" aria-label="Audit log pages">
            <button type="button" className="ghost-btn" disabled={offset === 0} onClick={() => setOffset(0)}>
              « Newest
            </button>
            <button
              type="button"
              className="ghost-btn"
              disabled={offset === 0}
              onClick={() => setOffset((o) => Math.max(0, o - AUDIT_PAGE_SIZE))}
            >
              ‹ Newer
            </button>
            {pages > 1 && (
              <span className="audit-page" aria-live="polite">
                Page {page} of {pages}
              </span>
            )}
            <button
              type="button"
              className="ghost-btn"
              disabled={last >= total}
              onClick={() => setOffset((o) => o + AUDIT_PAGE_SIZE)}
            >
              Older ›
            </button>
            <button
              type="button"
              className="ghost-btn"
              disabled={last >= total}
              onClick={() => setOffset((pages - 1) * AUDIT_PAGE_SIZE)}
            >
              Oldest »
            </button>
          </nav>
        </div>
      </div>
    </section>
  )
}
