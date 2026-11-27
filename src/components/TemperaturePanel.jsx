import { TEMPERATURE_KINDS, TEMPERATURE_THRESHOLDS } from '../config'
import Skeleton from './Skeleton'
import { formatCelsius, levelFor, temperatureFill } from '../lib/format'
import { ThermometerIcon } from './Icons'
import { noReadingsReason } from '../lib/temperatureReason'

// Only the parts the host actually reports are shown: an integrated GPU has
// no sensor of its own and DDR4 modules carry none, so on most machines two
// of TEMPERATURE_KINDS would read "no sensor" forever, and a row that can
// never change is noise in a panel meant to be glanced at.
const KINDS = TEMPERATURE_KINDS
const level = (kind, value) => levelFor(value, TEMPERATURE_THRESHOLDS[kind])

// The Windows exporter's thermal-zone names are ACPI paths (`\_TZ.THM0`),
// which mean nothing to anyone. Kept unique, made readable.
function sensorLabel(metric) {
  const raw = metric.sensor || metric.device || metric.name || ''
  return raw.replace(/^\\?_TZ\./, 'ACPI zone ') || metric.kind
}

/**
 * How hot the machine's parts are, by part.
 *
 * Both exporters publish this the same way - `unidash_temperature_celsius`,
 * with a `kind` label - because neither publishes it natively in a form that
 * knows which part a sensor belongs to. A script on each host reads the
 * sensors and does the classifying (see textfile/), so this panel only has to
 * group by `kind` and colour by threshold.
 *
 * `reading` is this panel's slice of the server page's instant batch
 * (ServerDetail), read at the page's `asOf` like every other panel on it, so
 * a host that is down shows how hot it was running before it went - which is
 * sometimes the whole story.
 */
/**
 * `virtual` is platformInfo(server) for a VM, cloud instance or WSL: it has no
 * sensors of its own, so the panel says so instead of reading anything.
 */
export default function TemperaturePanel({ reading, health = [], virtual = null }) {
  const { data, loading, error } = reading

  const byKind = new Map()
  for (const row of data) {
    const kind = row.metric.kind
    if (!kind) continue
    if (!byKind.has(kind)) byKind.set(kind, [])
    byKind.get(kind).push({ label: sensorLabel(row.metric), value: row.value })
  }
  // Hottest first within a part, so the row that matters is the one you
  // read first, and a stable order under that so rows do not shuffle.
  for (const rows of byKind.values()) {
    rows.sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
  }

  let hottest = null
  for (const kind of KINDS) {
    const top = byKind.get(kind.id)?.[0]
    if (top && (!hottest || top.value > hottest.value)) hottest = { ...top, kind: kind.id, kindLabel: kind.label }
  }

  const reported = byKind.size > 0

  return (
    <section className="panel temp-panel">
      <div className="panel-head">
        <div className="panel-title panel-title--temps">
          <ThermometerIcon />
          <span>Temperatures</span>
        </div>
        {hottest && !virtual && (
          <span
            className={`temp-hottest text-${level(hottest.kind, hottest.value) || 'ok'}`}
            title={`Hottest reading: ${hottest.kindLabel} · ${hottest.label}`}
          >
            {formatCelsius(hottest.value)} · {hottest.kindLabel}
          </span>
        )}
        {loading && !virtual && <span className="panel-loading">loading…</span>}
      </div>

      {virtual ? (
        <div className="panel-empty reveal">
          {virtual.long || 'Virtual machine'} - no sensors of its own. Temperatures are read on the physical host.
        </div>
      ) : error ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : !reported && loading ? (
        <Skeleton rows={4} />
      ) : !reported ? (
        <div className="panel-empty reveal">
          No temperature sensors reported.{' '}
          {noReadingsReason(health) || 'The host needs unidash-agent, which reads the sensors itself.'}
        </div>
      ) : (
        <div className="temp-groups reveal">
          {KINDS.filter((kind) => byKind.has(kind.id)).map((kind) => {
            const rows = byKind.get(kind.id)
            const max = rows[0].value
            const maxLevel = level(kind.id, max)
            return (
              <div key={kind.id} className="temp-group">
                <div className="temp-group-head">
                  <span className="temp-kind">{kind.label}</span>
                  <span className={`temp-max ${maxLevel ? `text-${maxLevel}` : ''}`}>
                    {formatCelsius(max)}
                  </span>
                </div>
                {rows.length > 0 && (
                  <ul className="temp-sensors">
                    {rows.map((row) => {
                      const rowLevel = level(kind.id, row.value)
                      return (
                        <li key={row.label} className="temp-sensor">
                          <span className="temp-sensor-name" title={row.label}>
                            {row.label}
                          </span>
                          <span className="temp-bar">
                            <span
                              className={`temp-bar-fill ${rowLevel ? `fill-${rowLevel}` : ''}`}
                              style={{ width: temperatureFill(row.value, TEMPERATURE_THRESHOLDS[kind.id]) }}
                            />
                          </span>
                          <span className={`temp-sensor-value ${rowLevel ? `text-${rowLevel}` : ''}`}>
                            {formatCelsius(row.value)}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
