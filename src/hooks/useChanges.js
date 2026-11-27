import { useCallback, useEffect, useMemo, useState } from 'react'
import { useQueryMany, useQueryRangeMany, useRefresh } from './usePrometheus'
import useStoredState from './useStoredState'
import { readStored, writeStored } from '../lib/storage.js'
import {
  ALERTS_RANGE,
  changedIds,
  flapsQuery,
  foldChanges,
  isStamp,
  seenQuery,
  upRangeQuery,
  windowStart,
} from '../lib/changes.js'

/**
 * What changed on the fleet since the reader last looked (lib/changes.js has
 * the rules), for the strip above the overview's board.
 *
 * Two steps. An instant batch first: how often each machine's `up` changed in
 * the window, and when each was last scraped. Then a range batch: `up` for
 * only the machines that changed, and the firing alerts. The range is the
 * expensive half - a day at a minute's step is 1440 points a series - and
 * asking it only about the machines that actually moved keeps a quiet fleet's
 * answer to a handful of series.
 *
 * On the page's refresh clock, rounded down to the minute: the questions are
 * asked at a minute's step, so a 15-second tick would ask the same thing four
 * times over. Both batches go through /api/prom/batch, which scopes them to
 * the machines this caller may see like every other query on the page.
 *
 * Two stamps in this browser's storage. `changesVisit` is when the overview
 * was last open here - read once, as the page mounts, so it is the PREVIOUS
 * visit - and rewritten every minute while it is. `changesDismissed` is the
 * last Dismiss; events before it are not shown again.
 *
 * @param fleet       the whole inventory, parked machines included
 * @param answeredAt  when the inventory last answered, or null before it has
 */
export default function useChanges(fleet, answeredAt) {
  const { at } = useRefresh()
  const end = Math.floor(at / 60_000) * 60
  const [visit] = useState(() => readStored('changesVisit', null, isStamp))
  const [dismissed, setDismissed] = useStoredState('changesDismissed', null, isStamp)
  useEffect(() => writeStored('changesVisit', end * 1000), [end])

  const since = windowStart(end, visit, dismissed)
  const minutes = Math.max(1, Math.round((end - since) / 60))

  const instant = useQueryMany({ flaps: flapsQuery(minutes), seen: seenQuery(minutes) }, end)
  // Latched: the range batch waits for the first instant answer (it needs to
  // know which machines to ask about), and after that is asked alongside the
  // next instant one with the ids it had - they rarely differ minute to minute.
  const [instantReady, setInstantReady] = useState(false)
  if (!instantReady && !instant.loading) setInstantReady(true)

  const flapRows = instant.rows('flaps').data
  const changed = useMemo(() => changedIds(flapRows), [flapRows])
  const ranges = useQueryRangeMany(
    instantReady ? { up: upRangeQuery(changed), alerts: ALERTS_RANGE } : {},
    minutes,
    end,
    minutes
  )
  const [settled, setSettled] = useState(false)
  if (!settled && instantReady && !ranges.loading) setSettled(true)

  const upRows = ranges.rows('up').data
  const alertRows = ranges.rows('alerts').data
  const seenRows = instant.rows('seen').data
  const inventoryAnswered = answeredAt != null
  const { events, more } = useMemo(
    () =>
      foldChanges({
        fleet,
        up: upRows,
        alerts: alertRows,
        seen: seenRows,
        sinceMs: since * 1000,
        endMs: end * 1000,
        dismissedMs: dismissed,
        inventoryAnswered,
      }),
    [fleet, upRows, alertRows, seenRows, since, end, dismissed, inventoryAnswered]
  )

  const dismiss = useCallback(() => setDismissed(Date.now()), [setDismissed])

  return { events, more, since: since * 1000, settled, dismiss }
}
