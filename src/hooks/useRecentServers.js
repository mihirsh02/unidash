import { useEffect } from 'react'
import useStoredState from './useStoredState.js'

/** How many recently opened servers the command palette offers first. */
export const RECENT_MAX = 5

/** A stored list is trusted only as what this writes: a few non-empty strings. */
export const isRecentList = (value) =>
  Array.isArray(value) && value.length <= RECENT_MAX && value.every((id) => typeof id === 'string' && id)

/** `id` moved to the front of `list`, once, and the list cut to RECENT_MAX. */
export function pushRecent(list, id) {
  if (!id) return list
  if (list[0] === id) return list
  return [id, ...list.filter((x) => x !== id)].slice(0, RECENT_MAX)
}

/**
 * The servers whose pages were opened last in this browser, newest first -
 * the command palette's first suggestions. Only ids: a name or an address
 * kept in storage would outlive a rename, a redaction or the machine itself,
 * and the palette looks every id up in the inventory it is shown, so one this
 * account can no longer see is simply not offered.
 *
 * @param openedId  the server whose page is on screen, or null
 */
export default function useRecentServers(openedId) {
  const [recent, setRecent] = useStoredState('recentServers', [], isRecentList)
  useEffect(() => {
    if (openedId) setRecent((list) => pushRecent(list, openedId))
  }, [openedId, setRecent])
  return recent
}
