import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import useDismiss from '../hooks/useDismiss'
import { filterServers, liveFleet, sortServers, statusText } from '../lib/fleet'
import { ChevronIcon, GridIcon, SearchIcon, ServerIcon } from './Icons'
import PlatformMark from './PlatformMark'

/**
 * The fleet, as a dropdown.
 *
 * This is how a machine is picked: the first entry is the overview page (alerts
 * and the fleet cards), every other entry opens one machine's detail page. The
 * list is always status-sorted, so an unreachable server is the first thing in
 * the menu regardless of how the grid below is ordered.
 *
 * Its own search box is deliberately separate from the fleet-page filters —
 * typing here narrows the menu to find a machine, and never changes what the
 * page behind it shows.
 *
 * The popup is positioned as fixed, measured from the button, rather than
 * absolutely inside it. It lives in the dock, a 64px column (a strip that
 * scrolls, on a phone); a 330px panel inside it would be clipped at the dock's
 * edge. Measured and fixed, it opens beside the dock instead.
 */
const SERVER_WORDS = {
  overview: 'Fleet overview',
  count: (n) => `${n} servers`,
  sub: 'Alerts and all servers',
  choose: 'Choose a server',
  search: 'Search servers',
  none: 'No servers yet — add one from the dock on the left.',
  list: 'Servers',
}
const NETWORK_WORDS = {
  overview: 'Network overview',
  count: (n) => `${n} ${n === 1 ? 'device' : 'devices'}`,
  sub: 'Alerts and every device',
  choose: 'Choose a device',
  search: 'Search devices',
  none: 'No network devices yet — add one from the dock on the left.',
  list: 'Devices',
}

export default function ServerMenu({
  fleet: allServers,
  selectedId,
  view,
  onSelectServer,
  onShowFleet,
  // On the network side the same picker, over the devices and in their words.
  network = false,
}) {
  const words = network ? NETWORK_WORDS : SERVER_WORDS
  // Archived machines are out of the fleet and out of this menu; the rail's
  // Archived row is the one way to reach them.
  const fleet = useMemo(() => liveFleet(allServers), [allServers])
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  // Which row the keyboard is on. -1 is the "Fleet overview" row, so arrow
  // keys walk the same path a mouse would.
  const [cursor, setCursor] = useState(-1)

  const rootRef = useRef(null)
  const buttonRef = useRef(null)
  // Where the popup sits, in viewport coordinates. Null until it is measured.
  const [anchor, setAnchor] = useState(null)

  // Beside the button, out to the right of the dock, kept inside the
  // viewport on both axes: a dock near the bottom of a short window (or along
  // the bottom of a phone) would otherwise open a panel that runs off the
  // end of the screen.
  const measure = useCallback(() => {
    const r = buttonRef.current?.getBoundingClientRect()
    if (!r) return null
    const GUTTER = 8
    const width = Math.min(330, window.innerWidth - 2 * GUTTER)
    const top = Math.max(GUTTER, Math.min(r.top - 12, window.innerHeight - 360))
    return {
      position: 'fixed',
      top,
      left: Math.max(GUTTER, Math.min(r.right + 14, window.innerWidth - width - GUTTER)),
      width,
      maxHeight: Math.max(180, window.innerHeight - top - GUTTER),
    }
  }, [])

  const fleetByStatus = useMemo(() => sortServers(fleet, 'status'), [fleet])
  const matches = useMemo(
    () => filterServers(fleetByStatus, query),
    [fleetByStatus, query]
  )

  // Looked up in everything, not just the live fleet: an archived server's
  // detail page still names itself in the button while it is open.
  const selected = allServers.find((s) => s.id === selectedId) || null
  const onDetail = view === 'server' && selected

  // Close on an outside click or Escape. Escape also returns focus to the
  // button, so keyboard users are not dropped at the top of the document.
  useDismiss(open, setOpen, rootRef, { onEscape: () => buttonRef.current?.focus() })

  // Fixed coordinates go stale when anything moves the button, so they are
  // re-measured on scroll (capture, to catch scrolling containers as well as
  // the page) and on resize.
  useEffect(() => {
    if (!open) return undefined
    const reanchor = () => setAnchor(measure())
    window.addEventListener('scroll', reanchor, true)
    window.addEventListener('resize', reanchor)
    return () => {
      window.removeEventListener('scroll', reanchor, true)
      window.removeEventListener('resize', reanchor)
    }
  }, [open, measure])

  // Opening resets the search and puts the cursor on whatever is current, so
  // Enter alone is a no-op rather than a surprise navigation. Done here rather
  // than in an effect: it is a consequence of the click, not of rendering.
  const toggle = () => {
    if (open) {
      setOpen(false)
      return
    }
    setQuery('')
    setCursor(onDetail ? fleetByStatus.findIndex((s) => s.id === selectedId) : -1)
    setAnchor(measure())
    setOpen(true)
  }

  const choose = (id) => {
    setOpen(false)
    if (id == null) onShowFleet()
    else onSelectServer(id)
  }

  const onListKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setCursor((c) => Math.min(matches.length - 1, c + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCursor((c) => Math.max(-1, c - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      choose(cursor < 0 ? null : matches[cursor]?.id ?? null)
    } else if (e.key === 'Home') {
      e.preventDefault()
      setCursor(-1)
    } else if (e.key === 'End') {
      e.preventDefault()
      setCursor(matches.length - 1)
    }
  }

  return (
    <div className="server-menu" ref={rootRef}>
      <button
        type="button"
        ref={buttonRef}
        className={`server-menu-button ${open ? 'open' : ''}`}
        onClick={toggle}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="server-menu-button-icon">
          {onDetail ? <ServerIcon /> : <GridIcon />}
        </span>
        <span className="server-menu-button-text">
          <span className="server-menu-button-label">
            {onDetail ? selected.name : words.overview}
          </span>
          <span className="server-menu-button-sub">
            {onDetail ? selected.instance : words.count(fleet.length)}
          </span>
        </span>
        {onDetail && <span className={`status-dot dot-${selected.status}`} />}
        <span className="server-menu-caret">
          <ChevronIcon />
        </span>
      </button>

      {open && (
        <div
          className="server-menu-pop"
          role="dialog"
          aria-label={words.choose}
          style={anchor || undefined}
        >
          <label className="search-field menu-search">
            <SearchIcon />
            <input name="server-search"
              autoFocus /* the menu only mounts on click, so no page focus is stolen */
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setCursor(-1)
              }}
              onKeyDown={onListKeyDown}
              placeholder="Search name, IP, OS…"
              aria-label={words.search}
            />
          </label>

          <div className="server-menu-list" role="listbox" onKeyDown={onListKeyDown}>
            <button
              type="button"
              role="option"
              aria-selected={!onDetail}
              className={`menu-row ${!onDetail ? 'current' : ''} ${cursor === -1 ? 'cursor' : ''}`}
              onClick={() => choose(null)}
              onMouseEnter={() => setCursor(-1)}
            >
              <span className="menu-row-icon">
                <GridIcon />
              </span>
              <span className="menu-row-text">
                <span className="menu-row-name">{words.overview}</span>
                <span className="menu-row-sub">{words.sub}</span>
              </span>
              <span className="menu-row-count">{fleet.length}</span>
            </button>

            {fleet.length === 0 ? (
              <p className="menu-empty">{words.none}</p>
            ) : matches.length === 0 ? (
              <p className="menu-empty">Nothing matches “{query}”.</p>
            ) : (
              <>
                <div className="menu-label">{words.list}</div>
                {matches.map((server, i) => (
                  <button
                    key={server.id}
                    type="button"
                    role="option"
                    aria-selected={server.id === selectedId}
                    className={`menu-row ${
                      onDetail && server.id === selectedId ? 'current' : ''
                    } ${cursor === i ? 'cursor' : ''}`}
                    onClick={() => choose(server.id)}
                    onMouseEnter={() => setCursor(i)}
                  >
                    <span className={`status-dot dot-${server.status}`} />
                    <span className="menu-row-text">
                      <span className="menu-row-name">{server.name}</span>
                      {server.instance ? <span className="menu-row-sub">{server.instance}</span> : null}
                    </span>
                    {/* WSL or a VM, as on its card; named for a screen reader
                        as part of the option. Nothing for own hardware. */}
                    <PlatformMark server={server} className="menu-row-platform" />
                    <span className={`menu-row-status status-${server.status}`}>
                      {statusText(server)}
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
