// The Monitoring stack tab's two pieces: a block per service, and a labelled
// row in it.

export function Row({ label, value, tone }) {
  return (
    <div className="stack-row">
      <span className="stack-label">{label}</span>
      <span className={`stack-value${tone ? ` text-${tone}` : ''}`}>{value}</span>
    </div>
  )
}

/**
 * One block on the tab.
 *
 * `showState` exists because not every block is a service. Prometheus and
 * Alertmanager are either up or down and saying so is the point; "API
 * performance - UP" says nothing, because a set of timings is not a thing
 * that can be down. Those blocks keep the dot, which still carries whether
 * the readings arrived, and drop the word.
 */
export function Service({ name, up, version, children, note, showState = true }) {
  return (
    <section className="stack-service">
      <div className="stack-service-head">
        <span className={`status-dot dot-${up ? 'up' : 'down'}`} />
        <span className="stack-service-name">{name}</span>
        <span className="stack-service-version">{version ? `v${version}` : ''}</span>
        {showState && (
          <span className={`stack-service-state ${up ? 'text-ok' : 'text-crit'}`}>
            {up ? 'up' : 'down'}
          </span>
        )}
      </div>
      {up ? <div className="stack-rows">{children}</div> : <div className="stack-note">{note}</div>}
    </section>
  )
}
