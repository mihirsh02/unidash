/**
 * How many configuration problems the API reports (useConfigProblems), as a
 * small count beside the way to them: the account menu's "Admin panel" and
 * the admin panel's "Monitoring stack" tab, where the list itself is. It was
 * a count on the "connected" badge in the top bar until the badge went; the
 * API's startup log says the same, and nobody reads that after a deploy.
 *
 * Amber while every one is a warning, red once any is an error. The figure
 * is drawn for the eye and hidden from a screen reader, which is told the
 * words instead as part of the control's name ("Admin panel, 2 configuration
 * problems"). Nothing at all when there are none.
 */
export default function ConfigCount({ problems }) {
  if (!problems?.length) return null
  const errors = problems.some((p) => p.level === 'error')
  const words = `${problems.length} configuration ${problems.length === 1 ? 'problem' : 'problems'}`
  return (
    <span className={`config-count ${errors ? 'is-error' : 'is-warning'}`} title={words}>
      <span aria-hidden="true">{problems.length}</span>
      <span className="visually-hidden">, {words}</span>
    </span>
  )
}
