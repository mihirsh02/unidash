/**
 * Placeholder bars in the shape of the rows that are about to arrive.
 *
 * A panel that renders its heading and nothing else while its query is in
 * flight, then grows to a dozen rows when the answer lands, moves everything
 * below it. Drawing the rows' outline first means the panel is already the
 * height it will be, so the answer replaces the outline instead of pushing
 * the page around. The widths vary so it reads as "rows", not as a table.
 *
 * `rows` is how many bars to draw; `pair` draws a label-and-value pair per
 * row (the Specifications shape) rather than a single bar.
 */
const WIDTHS = [38, 52, 44, 60, 35, 48, 56, 41]

export default function Skeleton({ rows = 5, pair = true, className = '' }) {
  return (
    <div className={`skeleton ${className}`} aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => {
        const w = WIDTHS[i % WIDTHS.length]
        return (
          <div key={i} className="skeleton-row">
            <span className="skeleton-bar" style={{ width: `${w}%` }} />
            {pair && <span className="skeleton-bar" style={{ width: `${Math.max(12, 70 - w)}%` }} />}
          </div>
        )
      })}
    </div>
  )
}
