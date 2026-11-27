import StateChip from './StateChip'

/**
 * One host's line in a findings panel.
 *
 * The updates and services panels ask different questions but present the same
 * shape: a status dot, the machine's name and address, what was found under
 * them, and on the right a chip summarising the finding with a note beside it.
 * This holds that layout so the two panels only carry their own semantics — and
 * so a third such panel does not restate the markup a third time.
 *
 * The left side stacks (name, then the findings); the chip and note on the
 * right are centred against the whole of that stack, so they sit midway
 * between the separator lines whatever the row holds.
 *
 * `tone` colours the dot: 'pending' for work to do, 'clean' for nothing to do,
 * 'unknown' for a host that is not reporting the metric at all.
 *
 * `server`, when given, is the machine the row is about: a parked one says so
 * beside its name, as its card does (StateChip), and an active one adds nothing.
 */
export default function HostRow({ tone = 'unknown', name, address, server = null, chip, aside, children }) {
  return (
    <div className={`host-row host-row--${tone}`}>
      <div className="host-row-main">
        <div className="host-row-head">
          <span className="host-dot" />
          <div className="host-row-id">
            <span className="host-row-name">{name}</span>
            {address ? <span className="host-row-addr">{address}</span> : null}
          </div>
          <StateChip server={server} />
        </div>
        {children}
      </div>
      {/* Always rendered, even empty: each is a fixed column, and a missing
          cell would shift the other. The note comes first and the chip last, so
          the chip is the rightmost thing on the row - the same order the alerts
          panel uses, which is what lets a reader scan one column of badges down
          the whole overview rather than one per panel in a different place. */}
      <span className="host-aside" title={aside || undefined}>
        {aside || ''}
      </span>
      <span className={chip ? `host-chip host-chip--${tone}` : 'host-chip host-chip--empty'}>
        {chip || ''}
      </span>
    </div>
  )
}
