// ---------------------------------------------------------------------------
// Which view is on screen, as a URL
// ---------------------------------------------------------------------------
// The view used to live in React state alone. Back left the app instead of
// leaving the page, a reload always landed on the overview, and a server's
// page could not be linked from an incident ticket. So the view is written to
// the hash - the views need nothing more, and a hash is never sent to
// the server, so nginx needs no route of its own for any of them:
//
//   #/                the fleet overview (also no hash at all)
//   #/network         the network side's overview (lib/side.js)
//   #/query           the PromQL explorer
//   #/availability    every server's availability over 7 and 30 days
//   #/server/<id>     one machine's detail page
//   #/admin[/<tab>]   the Super Admin's panel: users, audit, services, stack,
//                     storage, archives, agents, cliq
//
// Pure functions here; hooks/useHashRoute.js does the listening.
// ---------------------------------------------------------------------------

export const OVERVIEW = Object.freeze({ view: 'fleet', id: null })
export const NETWORK = Object.freeze({ view: 'network', id: null })

/** The admin panel's tabs, in its order; the first is where #/admin opens. */
export const ADMIN_TABS = Object.freeze(['users', 'audit', 'services', 'stack', 'storage', 'archives', 'agents', 'cliq'])

/** A hash (with or without its `#`) as `{ view, id }`. Anything unknown is the overview. */
export function parseRoute(hash) {
  const path = String(hash || '').replace(/^#/, '').replace(/^\/+/, '')
  if (path === 'query') return { view: 'promql', id: null }
  if (path === 'network') return NETWORK
  if (path === 'availability') return { view: 'availability', id: null }
  const admin = path.match(/^admin(?:\/([a-z]+))?\/?$/)
  if (admin) return { view: 'admin', id: ADMIN_TABS.includes(admin[1]) ? admin[1] : ADMIN_TABS[0] }
  const server = path.match(/^server\/([^/?#]+)\/?$/)
  if (server) {
    let id
    try {
      id = decodeURIComponent(server[1])
    } catch {
      // A malformed escape in a hand-edited link: nothing it could name.
      return OVERVIEW
    }
    if (id) return { view: 'server', id }
  }
  return OVERVIEW
}

/** The hash for a route. The overview is `#/`, so every view has one. */
export function formatRoute({ view, id } = OVERVIEW) {
  if (view === 'promql') return '#/query'
  if (view === 'network') return '#/network'
  if (view === 'availability') return '#/availability'
  if (view === 'admin') return id && id !== ADMIN_TABS[0] ? `#/admin/${id}` : '#/admin'
  if (view === 'server' && id) return `#/server/${encodeURIComponent(id)}`
  return '#/'
}

/** Do two routes name the same view? */
export const sameRoute = (a, b) => a.view === b.view && (a.id ?? null) === (b.id ?? null)
