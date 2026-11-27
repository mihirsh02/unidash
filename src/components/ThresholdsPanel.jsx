import { useId, useState } from 'react'
import { METRICS, formOf, parseOverrides, roleDefaults, roleLabel } from '../lib/thresholds'
import InfoTip from './InfoTip'

/**
 * The server page's "Alert thresholds": this machine's own warning and
 * critical lines for CPU, memory and disk, over its role's.
 *
 * A blank field is the role's line, which is its placeholder - so what the
 * machine is judged by is always on screen, typed or not. The rules check
 * the same figures (unidash_threshold) at their next scrape of the API, and
 * the warning line is the one they fire at; the critical one is where the
 * page turns red.
 *
 * Checked here as the API checks it (lib/thresholds.js parseOverrides), so a
 * mistake is named beside the field rather than coming back as a 422. Save
 * sends every metric at once; Reset goes back to the role's lines for all
 * three, straight away - the same one-click, reversible edit as the page's
 * other settings.
 *
 * Mounted per stored value (ServerDetail keys it), so a change saved from
 * another tab replaces the form rather than being edited over.
 */
export default function ThresholdsPanel({ server, onSave }) {
  const [form, setForm] = useState(() => formOf(server.thresholds))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const headId = useId()

  const base = roleDefaults(server.role)
  const { value, errors } = parseOverrides(form, server.role)
  const stored = parseOverrides(formOf(server.thresholds), server.role).value
  const dirty = JSON.stringify(value) !== JSON.stringify(stored)
  const invalid = Object.keys(errors).length > 0

  const save = async (next) => {
    setSaving(true)
    setError(null)
    try {
      await onSave?.(server, next)
      if (next === null) setForm(formOf(null))
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const field = (metric, level) => (
    <input
      type="number"
      name={`threshold-${metric.id}-${level}`}
      inputMode="decimal"
      min={0}
      max={100}
      step="any"
      value={form[metric.id][level]}
      placeholder={String(base[metric.id][level])}
      onChange={(e) => setForm((f) => ({ ...f, [metric.id]: { ...f[metric.id], [level]: e.target.value } }))}
      disabled={saving}
      aria-label={`${metric.label} ${level === 'warn' ? 'warning' : 'critical'} line, percent`}
      aria-invalid={errors[metric.id] ? true : undefined}
    />
  )

  return (
    <section className="panel thresholds-panel" aria-labelledby={headId}>
      <div className="panel-head">
        <div className="panel-title">
          <span id={headId}>Alert thresholds</span>
          <InfoTip label="About alert thresholds">
            The lines this machine is judged by. Blank uses the {roleLabel(server.role).toLowerCase()} role&rsquo;s
            line, shown in grey; alerts fire above the warning line.
          </InfoTip>
        </div>
      </div>
      <form
        className="thresholds-form"
        onSubmit={(e) => {
          e.preventDefault()
          if (!invalid && dirty) save(value)
        }}
      >
        <div className="thresholds-grid">
          {/* The column words for the eye; each field names itself in full. */}
          <div className="thresholds-row thresholds-head" aria-hidden="true">
            <span />
            <span>Warning %</span>
            <span>Critical %</span>
          </div>
          {METRICS.map((metric) => (
            <div key={metric.id} className="thresholds-row" role="group" aria-label={metric.label}>
              <span className="thresholds-metric">{metric.label}</span>
              {field(metric, 'warn')}
              {field(metric, 'crit')}
            </div>
          ))}
        </div>
        {(invalid || error) && (
          <ul className="thresholds-errors" role="alert">
            {Object.values(errors).map((text) => (
              <li key={text}>{text}</li>
            ))}
            {error && <li>{error}</li>}
          </ul>
        )}
        <div className="thresholds-actions">
          <button type="submit" className="primary-btn" disabled={saving || invalid || !dirty}>
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            className="ghost-btn"
            // Nothing stored to clear: only the unsaved typing goes.
            onClick={() => (stored === null ? setForm(formOf(null)) : save(null))}
            disabled={saving || (stored === null && !dirty)}
            title={`Use the ${roleLabel(server.role).toLowerCase()} role's lines for all three`}
          >
            Reset
          </button>
        </div>
      </form>
    </section>
  )
}
