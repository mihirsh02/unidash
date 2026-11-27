import { useId, useState } from 'react'

/**
 * A capped list of findings with a "+N more" tail.
 *
 * The Services and Updates panels both name the first few items per host and
 * fold the rest into a count; only the item renderer and the tail's wording
 * differ. Like HostRow, this holds the shared shape so a third such panel does
 * not restate it.
 *
 * @param items     the metric label sets to list
 * @param limit     how many to name before folding; omit to name all
 * @param keyOf     stable key for an item; receives (item, index) so a
 *                  caller can fall back to the position when the label it
 *                  would key on is missing - a key must never be undefined
 * @param render    renders one item
 * @param moreLabel what the folded ones are, e.g. "more not running"
 *
 * The tail is a button: it unfolds the rest in place, and folds them again.
 * It sets aria-expanded like every other expander, so the list scrolls
 * itself into view when it grows (lib/reveal.js).
 */
export default function FindingItems({ items, limit, keyOf, render, moreLabel }) {
  const [all, setAll] = useState(false)
  const listId = useId()
  const folded = !!limit && items.length > limit
  const shown = folded && !all ? items.slice(0, limit) : items

  return (
    <ul className="finding-items" id={listId}>
      {shown.map((item, i) => (
        <li key={keyOf(item, i) ?? i} className="finding-item">
          {render(item)}
        </li>
      ))}
      {folded && (
        <li className="finding-item finding-item--more">
          <button
            type="button"
            className="finding-more-btn"
            onClick={() => setAll((v) => !v)}
            aria-expanded={all}
            aria-controls={listId}
          >
            {all ? 'Show fewer' : `+${items.length - limit} ${moreLabel}`}
          </button>
        </li>
      )}
    </ul>
  )
}
