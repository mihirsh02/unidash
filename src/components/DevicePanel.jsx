import InfoTip from './InfoTip'
import Skeleton from './Skeleton'
import { readingState } from '../lib/devicePanels'

/**
 * The frame every device type's own panel shares (UpsPanel, PduPanel,
 * SensorsPanel, NasStoragePanel, WapClientsPanel): its title with the
 * type's mark and an "i" for its note, something short beside the title,
 * and the panel's body once the device has answered.
 *
 * Nothing at all for a device that has answered and reports none of the
 * panel's readings: the panel is what the type COULD report, and a box
 * saying so for a PDU that meters nothing is a question, not information.
 * While the first answer is in flight it holds its place with a skeleton,
 * so the page does not jump when it lands.
 *
 * @param readings  the panel's slices of the page's instant batch, by role
 * @param info      the note behind the "i", or nothing
 * @param aside     beside the title: a state, a total
 */
export default function DevicePanel({ className, icon, title, info, infoLabel, aside, readings, rows = 3, children }) {
  const { reported, error, waiting } = readingState(readings)
  if (!reported && !error && !waiting) return null
  return (
    <section className={`panel device-panel ${className}`}>
      <div className="panel-head">
        <div className="panel-title panel-title--device">
          {icon}
          <span>{title}</span>
          {info && reported && <InfoTip label={infoLabel || `About ${title}`}>{info}</InfoTip>}
        </div>
        {reported && aside}
      </div>
      {error && !reported ? (
        <div className="panel-empty panel-error">{error}</div>
      ) : waiting ? (
        <Skeleton rows={rows} />
      ) : (
        <div className="reveal">{children}</div>
      )}
    </section>
  )
}

/** One figure: what it is, and its value, coloured when past its line. */
export function Figure({ label, value, tone, bar }) {
  return (
    <div className="device-figure">
      <dt>{label}</dt>
      <dd className={tone ? `text-${tone}` : undefined}>{value}</dd>
      {bar != null && (
        <span className="temp-bar device-figure-bar" aria-hidden="true">
          <span className={`temp-bar-fill fill-${tone || 'ok'}`} style={{ width: `${Math.max(0, Math.min(100, bar))}%` }} />
        </span>
      )}
    </div>
  )
}
