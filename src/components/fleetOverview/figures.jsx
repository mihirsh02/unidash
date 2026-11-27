// What a fleet card draws for a machine's readings: three rings (CPU,
// memory, disk), a network device's ports in the same three places, and
// the hottest temperature per part as bars.

import { TEMPERATURE_KINDS, TEMPERATURE_THRESHOLDS } from '../../config'
import { DIALECTS } from '../../metrics'
import { formatDuration, formatValue, levelFor, temperatureFill } from '../../lib/format'
import { thresholdsFor } from '../../lib/thresholds'
import { deviceCells } from '../../lib/side'

/**
 * A ring gauge: the arc is the value, the number sits inside it, the label
 * under it. Three of these read at a glance across a row of cards in a way
 * three stacked bars did not - the eye finds the fullest ring, not the
 * longest line.
 */
const RING_R = 17
const RING_C = 2 * Math.PI * RING_R

// `text` and `level` are for a cell that is not a percentage against a limit -
// a network device's port count, its uptime - which say their own reading and
// their own tone; `value` is then only how much of the arc to draw.
function Ring({ label, value, thresholds, muted = false, text, level: tone, title }) {
  const level = tone !== undefined ? tone : levelFor(value, thresholds)
  const known = value != null && Number.isFinite(value)
  const pct = known ? Math.min(100, Math.max(0, value)) : 0
  const said = text ?? (known ? `${Math.round(value)}%` : '—')
  return (
    <div
      className={`ring${muted ? ' ring--muted' : ''}`}
      title={title ?? (text != null ? `${label} ${said}` : known ? `${label} ${formatValue(value, 'percent')}` : `${label}: no data`)}
    >
      <svg className="ring-svg" viewBox="0 0 44 44" aria-hidden="true">
        <circle className="ring-track" cx="22" cy="22" r={RING_R} />
        <circle
          className={`ring-arc${level ? ` ring-${level}` : ''}`}
          cx="22"
          cy="22"
          r={RING_R}
          strokeDasharray={`${(pct / 100) * RING_C} ${RING_C}`}
        />
      </svg>
      <span className={`ring-value${level ? ` text-${level}` : ''}`}>{said}</span>
      <span className="ring-label">{label}</span>
    </div>
  )
}

// Coloured by the machine's own lines (lib/thresholds.js) - a database
// server's memory is amber at 95, not 80 - which are the lines its alerts use.
function Rings({ server, muted = false }) {
  return (
    <div className="server-card-rings">
      <Ring label="CPU" value={server.cpu} thresholds={thresholdsFor(server, 'cpu')} muted={muted} />
      <Ring label="Memory" value={server.memory} thresholds={thresholdsFor(server, 'memory')} muted={muted} />
      <Ring label="Disk" value={server.disk} thresholds={thresholdsFor(server, 'disk')} muted={muted} />
    </div>
  )
}

/** "12d", "5h", "40m": the largest unit only, which is what fits inside a ring. */
function shortDuration(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '—'
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`
  return `${Math.max(0, Math.floor(seconds / 60))}m`
}

/**
 * A network device's card: the same three cells in the same places, so a
 * switch's card is the shape of its neighbours'. Its ports first - enabled
 * ports that are up, of all the enabled ones - then CPU and memory where the
 * device reports them (HOST-RESOURCES-MIB), and where it does not, the ports
 * that are down and how long it has been up.
 *
 * "Down" is a count, not an alarm: an access switch's unused ports are
 * enabled with nothing plugged in, and a card red for ever would be read as
 * noise. The arc turns green only when every enabled port is up;
 * NetworkInterfaceDown is what says a link was lost.
 *
 * Which of the pair each place holds is lib/side.js deviceCells', which is
 * also what the list and table views' headings are named from.
 */
function NetworkRings({ server, muted = false }) {
  const up = server.interfacesUp
  const down = server.interfacesDown ?? (up != null ? 0 : null)
  const enabled = up != null ? up + down : null
  const share = (n) => (enabled ? (n / enabled) * 100 : null)
  const [, second, third] = deviceCells(server)
  return (
    <div className="server-card-rings">
      <Ring
        label="Ports up"
        value={share(up)}
        text={enabled != null ? `${up}/${enabled}` : '—'}
        level={enabled && !down ? 'ok' : null}
        title={enabled != null ? `${up} of ${enabled} enabled ports up` : 'Ports: no data'}
        muted={muted}
      />
      {second === 'cpu' ? (
        <Ring label="CPU" value={server.cpu} thresholds={thresholdsFor(server, 'cpu')} muted={muted} />
      ) : (
        <Ring
          label="Ports down"
          value={share(down)}
          text={down != null ? String(down) : '—'}
          level={null}
          title={down != null ? `${down} enabled port${down === 1 ? '' : 's'} with no link` : 'Ports: no data'}
          muted={muted}
        />
      )}
      {third === 'memory' ? (
        <Ring label="Memory" value={server.memory} thresholds={thresholdsFor(server, 'memory')} muted={muted} />
      ) : (
        <Ring
          label="Uptime"
          value={null}
          text={shortDuration(server.uptime)}
          level={null}
          title={server.uptime != null ? `Up ${formatDuration(server.uptime)}` : 'Uptime: no data'}
          muted={muted}
        />
      )}
    </div>
  )
}

export /** The card's figures: a network device's own, or the three rings. */
function CardFigures({ server, muted = false }) {
  return DIALECTS[server.os]?.interfacesUp ? (
    <NetworkRings server={server} muted={muted} />
  ) : (
    <Rings server={server} muted={muted} />
  )
}

/**
 * The hottest reading per part, as bars. Bars, not rings: a temperature is
 * not a share of anything, and the bar's scale puts the critical line at the
 * same place for every part so a disk at 60°C and a CPU at 90°C are both "at
 * the line". Only the parts this host has a sensor for are listed.
 */
export function TempBars({ temps }) {
  const rows = TEMPERATURE_KINDS.filter((k) => temps && Number.isFinite(temps[k.id]))
  if (!rows.length) return null
  return (
    <div className="server-card-temps">
      {rows.map((k) => {
        const value = temps[k.id]
        const thresholds = TEMPERATURE_THRESHOLDS[k.id]
        const level = levelFor(value, thresholds)
        return (
          <div key={k.id} className="meter">
            <div className="meter-head">
              <span className="meter-label">{k.label} temp</span>
              <span className={`meter-value${level ? ` text-${level}` : ''}`}>{Math.round(value)}°C</span>
            </div>
            <div className="meter-track">
              <div
                className={`meter-fill${level ? ` fill-${level}` : ''}`}
                style={{ width: temperatureFill(value, thresholds) }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}
