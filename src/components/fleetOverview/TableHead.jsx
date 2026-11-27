/**
 * The column headings of the two row views.
 *
 * Rendered in every view and shown only in the list and table ones, which is
 * where a heading means anything: the card views scatter their cards, and a
 * column heading over a grid of them would be a lie about the layout. Under
 * a heading the per-cell CPU / Memory / Disk words are repetition, so those
 * two views hide them (fleet.css) - and the grid and compact cards, which
 * have no heading, keep them.
 *
 * `role="presentation"` because this is a drawing of a table and not one. The
 * rows underneath are buttons that open a machine, and announcing a header
 * over them would promise a grid relationship to assistive tech that the
 * markup does not have. The per-ring labels stay in the DOM for exactly that
 * reason - fleet.css hides them from the eye only.
 *
 * The three figures are wrapped so the list view can lay them out over its
 * own three-ring cell; the table view unwraps them into its columns. "Last
 * known" is the table's alone - see LastKnownCell. The final column is
 * deliberately unlabelled: it carries what the machine runs and for how long,
 * and no one word is honest for both.
 *
 * The network side's Devices panel names its own columns (lib/side.js
 * deviceHeading): a switch's row holds its ports, CPU or ports down, memory
 * or uptime in those three places, and "CPU / Memory / Disk" over them was
 * wrong twice in three. Only the words change - the columns are the same
 * ones, so the widths are too - and a heading that names two figures says
 * all of itself on hover, where its column is too narrow to.
 */
const SERVER_FIGURES = ['CPU', 'Memory', 'Disk']

export default function TableHead({ row = 'Server', figures = SERVER_FIGURES }) {
  return (
    <div className="server-grid-head" role="presentation">
      <span>{row}</span>
      <span className="server-grid-head-figures">
        {figures.map((name) => (
          <span key={name} title={name.includes(' / ') ? name : undefined}>
            {name}
          </span>
        ))}
      </span>
      <span className="server-grid-head-seen">Last known</span>
      <span />
    </div>
  )
}
