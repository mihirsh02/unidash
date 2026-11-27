import { useEffect, useMemo, useRef, useState } from 'react'
import { DIALECTS } from '../metrics'
import { createServer, scanNetwork } from '../lib/inventory'
import { SearchIcon } from './Icons'
import Modal from './Modal'

/**
 * A sensible range to offer first: the /24 of the fleet's most common
 * subnet, or of the machine answering right now if the fleet is empty. The
 * person scanning almost always means "the network my servers are on".
 */
function suggestRange(fleet) {
  const counts = new Map()
  for (const s of fleet) {
    for (const a of s.addresses || [s.address]) {
      const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(a || '')
      if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1)
    }
  }
  const best = [...counts].sort((a, b) => b[1] - a[1])[0]
  return best ? `${best[0]}.0/24` : ''
}

/**
 * Find machines that run an exporter but were never added.
 *
 * Prometheus does not look for targets, so UniDash does: the API sweeps the
 * range for the three exporter ports and reads each hit's metrics page for
 * its hostname. What comes back is listed here - the unknown machines ticked,
 * the ones already in the fleet named - and one click adds the ticked ones as
 * active servers, named after their hostname where the exporter gave one.
 */
export default function ScanDialog({ fleet = [], onClose, onAdded }) {
  const [range, setRange] = useState(() => suggestRange(fleet))
  const [scanning, setScanning] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const [picked, setPicked] = useState(() => new Set())
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState([])

  const inputRef = useRef(null)
  const abortRef = useRef(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // Abort a scan still running when the dialog goes away - and only then.
  // `onClose` is a fresh function on every parent render, and the parent
  // re-renders on every refresh tick, so tying this to it would cancel a
  // scan a few seconds in and report nothing.
  useEffect(() => () => abortRef.current?.abort(), [])

  const scan = async (e) => {
    e?.preventDefault()
    if (!range.trim() || scanning) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setScanning(true)
    setError(null)
    setResult(null)
    setAdded([])
    try {
      const r = await scanNetwork(range.trim(), null, controller.signal)
      setResult(r)
      // Everything new is ticked by default: finding it is why we scanned.
      setPicked(new Set(r.hits.filter((h) => !h.known_id).map((h) => `${h.address}:${h.port}`)))
    } catch (err) {
      if (err.name !== 'AbortError') setError(err.message)
    } finally {
      setScanning(false)
    }
  }

  const toggle = (key) =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const unknown = useMemo(() => (result?.hits || []).filter((h) => !h.known_id), [result])
  const known = useMemo(() => (result?.hits || []).filter((h) => h.known_id), [result])
  const toAdd = unknown.filter((h) => picked.has(`${h.address}:${h.port}`))

  const addPicked = async () => {
    if (!toAdd.length || adding) return
    setAdding(true)
    setError(null)
    // All at once: the round trips overlap, and the API serialises the writes
    // itself. Each result is kept, so one failure does not hide the others.
    const settled = await Promise.allSettled(
      toAdd.map((h) =>
        createServer({
          // Named by hostname where the exporter said one; by address
          // otherwise, which is at least true and can be renamed on its page.
          name: (h.hostname || h.address).toLowerCase(),
          address: h.address,
          os: h.os,
          ...(h.port !== DIALECTS[h.os]?.port ? { port: h.port } : {}),
        })
      )
    )
    const done = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value)
    const failed = settled.filter((r) => r.status === 'rejected')
    try {
      if (failed.length) throw new Error(failed.map((r) => r.reason?.message || 'failed').join('; '))
      setAdded(done)
      setPicked(new Set())
      // Re-mark what was just added as known, so the list reads true without
      // a second scan.
      setResult((r) =>
        r && {
          ...r,
          hits: r.hits.map((h) => {
            const c = done.find((s) => s.address === h.address && s.port === h.port)
            return c ? { ...h, known_as: c.name, known_id: c.id } : h
          }),
        }
      )
      onAdded(done)
    } catch (err) {
      setError(err.message)
      if (done.length) onAdded(done)
    } finally {
      setAdding(false)
    }
  }

  return (
    <Modal title="Scan the network" titleId="scan-title" className="modal--wide" onClose={onClose}>
      <form className="modal-body" onSubmit={scan}>
        <label className="field">
          <span className="field-label">Address range</span>
          <div className="scan-input">
            <input name="scan-range"
              ref={inputRef}
              value={range}
              onChange={(e) => setRange(e.target.value)}
              placeholder="172.23.4.0/24"
              spellCheck={false}
              required
              disabled={scanning}
            />
            <button type="submit" className="primary-btn" disabled={scanning || !range.trim()}>
              <SearchIcon />
              {scanning ? 'Scanning…' : 'Scan'}
            </button>
          </div>
          <span className="field-hint">
            A CIDR, a range like 10.0.0.1-10.0.0.60, or one address; up to 1024 addresses. Only the
            exporter ports are tried (9100, 9182), so this finds machines set up to be monitored
            and nothing else. Network devices answer SNMP, which a scan cannot see: add them by
            hand.
          </span>
        </label>

        {error && <div className="panel-error modal-error">{error}</div>}

        {result && (
          <div className="scan-results">
            <div className="scan-summary">
              {result.addresses} addresses · {result.hits.length} exporter
              {result.hits.length === 1 ? '' : 's'} found
              {known.length ? ` · ${known.length} already monitored` : ''}
            </div>

            {unknown.length === 0 && known.length === 0 && (
              <div className="panel-empty">
                Nothing answered on an exporter port in this range. A machine that should be here
                needs the exporter installed and its port open to this API.
              </div>
            )}

            {unknown.length > 0 && (
              <ul className="scan-list">
                {unknown.map((h) => {
                  const key = `${h.address}:${h.port}`
                  return (
                    <li key={key} className="scan-hit">
                      <label className="scan-hit-main">
                        <input name="scan-pick"
                          type="checkbox"
                          checked={picked.has(key)}
                          onChange={() => toggle(key)}
                          disabled={adding}
                        />
                        <span className="scan-hit-name">{h.hostname || h.address}</span>
                        <code className="scan-hit-addr">{key}</code>
                      </label>
                      <span className="finding-tag">{h.exporter}</span>
                    </li>
                  )
                })}
              </ul>
            )}

            {known.length > 0 && (
              <ul className="scan-list scan-list--known">
                {known.map((h) => (
                  <li key={`${h.address}:${h.port}`} className="scan-hit scan-hit--known">
                    <span className="scan-hit-main">
                      <span className="status-dot dot-up" />
                      <span className="scan-hit-name">{h.known_as}</span>
                      <code className="scan-hit-addr">
                        {h.address}:{h.port}
                      </code>
                    </span>
                    <span className="finding-tag">already monitored</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {added.length > 0 && (
          <div className="detail-banner info">
            Added {added.map((s) => s.name).join(', ')}. Prometheus starts scraping within ten
            seconds; each opens from the fleet grid.
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="ghost-btn" onClick={onClose} disabled={adding}>
            {added.length ? 'Done' : 'Cancel'}
          </button>
          <button
            type="button"
            className="primary-btn"
            onClick={addPicked}
            disabled={adding || toAdd.length === 0}
          >
            {adding
              ? 'Adding…'
              : toAdd.length
                ? `Add ${toAdd.length} server${toAdd.length === 1 ? '' : 's'}`
                : 'Add selected'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
