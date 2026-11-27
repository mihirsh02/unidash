import { FOCUS_ALL, typeFocus } from '../../lib/side'

/**
 * The network overview's summary: how many devices, of which types, and the
 * port facts that are news - above every panel, like "What changed" on the
 * overview.
 *
 * Every count that names devices is also the filter for them: pressing it
 * narrows the whole page to what it counts, and pressing it again undoes
 * that - the same rule as the rail's rollup. A count of none cannot be
 * pressed. A type appears only when the fleet has one.
 *
 * @param total    devices on the page before any focus
 * @param types    lib/side.js typeGroups over them
 * @param ports    lib/side.js portTotals
 * @param facts    { lostLink, saturated, rebooted }: counts, or null while unknown
 * @param focus    what the page is narrowed to (lib/side.js)
 */
export default function NetworkStrip({ total, types, ports, facts, focus, onFocus }) {
  const chip = (id, count, children, tone = '') => {
    const on = focus === id
    return (
      <button
        key={id}
        type="button"
        // Pressed-looking only for a narrowing: "all devices" is where the
        // page rests, and marking it would mark the strip at rest.
        className={`net-chip${tone && count ? ` net-chip--${tone}` : ''}${on && id !== FOCUS_ALL ? ' is-on' : ''}`}
        aria-pressed={on}
        disabled={!on && !count}
        onClick={() => onFocus(on ? FOCUS_ALL : id)}
      >
        {children}
      </button>
    )
  }
  const n = (value) => <b>{value == null ? '—' : value}</b>

  return (
    <div className="net-strip" role="group" aria-label="Network summary">
      {chip(
        FOCUS_ALL,
        total,
        <>
          {n(total)} {total === 1 ? 'device' : 'devices'}
        </>
      )}
      {types.map((t) =>
        chip(
          typeFocus(t.key),
          t.servers.length,
          <>
            {n(t.servers.length)} {t.servers.length === 1 ? t.label : t.plural}
          </>
        )
      )}
      {/* Not a filter: every device has ports that are up. */}
      <span className="net-chip net-chip--plain">
        {ports.enabled ? (
          <>
            {n(ports.up)} of {n(ports.enabled)} ports up
          </>
        ) : (
          <>{n(null)} ports up</>
        )}
      </span>
      {chip(
        'lostLink',
        facts.lostLink,
        <>
          {n(facts.lostLink)} {facts.lostLink === 1 ? 'port lost its link' : 'ports lost their link'}
        </>,
        'crit'
      )}
      {chip(
        'saturated',
        facts.saturated,
        <>
          {n(facts.saturated)} {facts.saturated === 1 ? 'link' : 'links'} over 85%
        </>,
        'warn'
      )}
      {chip(
        'rebooted',
        facts.rebooted,
        <>
          {n(facts.rebooted)} rebooted today
        </>
      )}
    </div>
  )
}
