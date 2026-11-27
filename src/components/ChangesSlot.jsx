import { lazy, Suspense, useState } from 'react'
import { readStored } from '../lib/storage.js'

// Everything the strip is - the questions it asks, the folding of their
// answers, the row it draws - is a chunk of its own, asked for as the
// overview mounts. It is the dashboard's newest and least essential part, and
// the page draws its first frame without waiting for any of it.
const ChangesStrip = lazy(() => import('./ChangesStrip'))

const isBoolean = (v) => typeof v === 'boolean'

/** The row the strip takes, empty: the same height, nothing in it. */
const ChangesPlaceholder = () => <div className="changes-strip changes-strip--pending" aria-hidden="true" />

/**
 * Where the "what changed" strip goes, above the overview's board.
 *
 * Nothing at all while there is nothing to say, so a quiet fleet's page is
 * exactly what it was. When there is, it is one row across the board.
 *
 * Its answer arrives after the panels', and a row appearing above them would
 * push every one of them down as it landed. So whether the strip was up last
 * time is remembered (like the alert list's row count, `changesShown`) and,
 * if it was, the row is held open from the first frame - here while the
 * chunk loads, then by the strip itself until its answer is in: a page that
 * had changes to show usually still has, and then nothing moves. A page that
 * did not reserves nothing, and the strip arriving on it is the one shift
 * left - the price of news arriving.
 */
export default function ChangesSlot({ fleet, answeredAt }) {
  const [heldOpen] = useState(() => readStored('changesShown', false, isBoolean))
  return (
    <Suspense fallback={heldOpen ? <ChangesPlaceholder /> : null}>
      <ChangesStrip fleet={fleet} answeredAt={answeredAt} heldOpen={heldOpen} />
    </Suspense>
  )
}
