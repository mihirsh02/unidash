import { useCallback, useEffect, useRef, useState } from 'react'

import { fetchEvents, fetchUnseen, markSeen, newsFrom } from '../lib/handled.js'
import { useRefresh } from './prometheus/refresh.js'

/** The most cards on screen at once; older ones make room for newer. */
const MAX_CARDS = 3

/**
 * What other people are doing about alerts, for the one reading this tab.
 *
 * On sign-in: what happened since this account last looked ("while you were
 * away", from /api/alerts/events/unseen - per account, so a second browser
 * shows the same). Then, on the dashboard's own refresh clock, anything newer
 * than the last event seen: a card at the top for each (`cards`), and the
 * account's "last seen" moved on, so its next visit does not tell it again.
 * A tab nobody is looking at does not count as seeing: while it is hidden,
 * news goes on the away list instead, and nothing is marked.
 *
 * `enabled` false (signed out, or the database down) asks for nothing.
 */
export default function useAlertNews({ enabled, me }) {
  const { tick } = useRefresh()
  const [away, setAway] = useState([])
  const [cards, setCards] = useState([])
  // The newest event id this tab knows of, and the ids it has shown: refs,
  // because nothing renders from them and a poll must read the latest.
  const latest = useRef(null)
  const shown = useRef(new Set())

  useEffect(() => {
    if (!enabled) return undefined
    let cancelled = false
    fetchUnseen()
      .then((body) => {
        if (cancelled || !body) return
        latest.current = body.latest_id ?? 0
        const events = (body.events || []).filter((e) => e.by !== me)
        events.forEach((e) => shown.current.add(e.id))
        setAway(events)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [enabled, me])

  useEffect(() => {
    if (!enabled || latest.current == null) return undefined
    let cancelled = false
    fetchEvents({ after: latest.current })
      .then((body) => {
        if (cancelled || !body) return
        const news = newsFrom(body.events || [], { me, seen: shown.current })
        latest.current = Math.max(latest.current, body.latest_id ?? 0)
        if (!news.length) return
        news.forEach((e) => shown.current.add(e.id))
        if (typeof document !== 'undefined' && document.hidden) {
          setAway((list) => [...news.slice().reverse(), ...list])
          return
        }
        setCards((list) => [...list, ...news].slice(-MAX_CARDS))
        markSeen(Math.max(...news.map((e) => e.id))).catch(() => {})
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [enabled, me, tick])

  const dismissCard = useCallback((id) => setCards((list) => list.filter((e) => e.id !== id)), [])

  const dismissAway = useCallback(() => {
    const newest = Math.max(latest.current ?? 0, ...away.map((e) => e.id))
    setAway([])
    if (newest > 0) markSeen(newest).catch(() => {})
  }, [away])

  return { away, cards, dismissCard, dismissAway }
}
