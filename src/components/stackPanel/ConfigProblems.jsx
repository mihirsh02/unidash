/**
 * What the API says is wrong with its configuration (useConfigProblems),
 * at the top of the Monitoring stack tab - the list behind the count on the
 * tab and on the menu's Admin panel (ConfigCount.jsx); `errors` is how many
 * of them are errors.
 */
export default function ConfigProblems({ problems, errors }) {
  return (
    <section className="stack-service stack-config" aria-label="Configuration problems">
      <div className="stack-service-head">
        <span className={`status-dot dot-${errors ? 'down' : 'warn'}`} />
        <span className="stack-service-name">Configuration</span>
        <span className={`stack-service-state ${errors ? 'text-crit' : 'text-warn'}`}>
          {problems.length} {problems.length === 1 ? 'problem' : 'problems'}
        </span>
      </div>
      <ul className="stack-config-list">
        {problems.map((p) => (
          <li key={`${p.name}:${p.message}`} className={p.level === 'error' ? 'text-crit' : 'text-warn'}>
            <code>{p.name}</code> {p.message}
          </li>
        ))}
      </ul>
    </section>
  )
}
