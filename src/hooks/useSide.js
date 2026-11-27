import { useCallback, useLayoutEffect, useState } from 'react'
import { readStored } from '../lib/storage.js'
import { NETWORK, OVERVIEW } from '../lib/route.js'
import { fixedSide, isSide } from '../lib/side.js'
import useAuth from './useAuth.js'
import useStoredState from './useStoredState.js'

// Remembered per browser, like the layout: the dashboard opens on the side it
// was last used on.
const STORED = 'side'

/**
 * Which side of the dashboard is on screen - 'servers' or 'network' - and the
 * way to the other one (lib/side.js).
 *
 * The overviews are the side's own addresses: #/ is the servers' and
 * #/network the network devices', so a bookmark or a link to either always
 * opens it, and Back between them is Back. Every other page - a machine's,
 * Availability, the query explorer - is on the side last used. A load of #/
 * (or of no hash at all) in a browser last used on the network side opens
 * the network overview instead, rewriting the address rather than adding to
 * the history; that is what "opens on the side you last used" means, and it
 * is done before the first frame, so the servers' overview is never drawn
 * and thrown away.
 *
 * An account held to one side (a network account, a servers account, a
 * browser nobody is signed in on) is only ever on that side: its overview
 * address is corrected to it, and it is offered no switch (`canSwitch`).
 *
 * @param route     the route on screen (hooks/useHashRoute.js)
 * @param navigate  its navigate
 * @returns {{ side, canSwitch, switchTo, overview }} `overview` is the side's
 *          own overview route, which "back to the overview" goes to
 */
export default function useSide(route, navigate) {
  const { side: sessionSide, isAdmin } = useAuth()
  const fixed = fixedSide(sessionSide, isAdmin)
  const [stored, setStored] = useStoredState(STORED, 'servers', isSide)

  // This load opened on #/ in a browser last used on the network side. Read
  // from storage directly: the state above is the same value, but this has
  // to be settled in the first render, not after it. True until the address
  // has moved on from #/, which the effect below does before the first paint.
  const [opening, setOpening] = useState(
    () => !fixed && route.view === 'fleet' && readStored(STORED, 'servers', isSide) === 'network'
  )
  if (opening && route.view !== 'fleet') setOpening(false)

  const routeSide =
    route.view === 'network' ? 'network' : route.view === 'fleet' ? (opening ? 'network' : 'servers') : stored
  const side = fixed ?? routeSide

  // Before paint, so the address and the page agree from the first frame.
  useLayoutEffect(() => {
    if (opening) navigate(NETWORK, { replace: true })
    // A held account on the other side's overview address: a link somebody
    // shared, or the account that was signed in before this one.
    else if (fixed === 'network' && route.view === 'fleet') navigate(NETWORK, { replace: true })
    else if (fixed === 'servers' && route.view === 'network') navigate(OVERVIEW, { replace: true })
  }, [opening, fixed, route.view, navigate])

  // The side of whichever overview is up is the side last used.
  if (!fixed && !opening && (route.view === 'fleet' || route.view === 'network') && stored !== routeSide) {
    setStored(routeSide)
  }

  const switchTo = useCallback(
    (next) => {
      if (fixed || !isSide(next)) return
      setStored(next)
      // Availability has a page on both sides, and stays; everywhere else
      // lands on the other side's overview - a server's page has no
      // counterpart among the devices, nor a device's among the servers.
      if (route.view === 'availability') return
      navigate(next === 'network' ? NETWORK : OVERVIEW)
    },
    [fixed, route.view, navigate, setStored]
  )

  return { side, canSwitch: !fixed, switchTo, overview: side === 'network' ? NETWORK : OVERVIEW }
}
