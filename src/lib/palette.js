// ---------------------------------------------------------------------------
// The command palette's list, and how typing narrows it
// ---------------------------------------------------------------------------
// components/CommandPalette.jsx draws it; this decides what is in it. Two
// kinds of entry: every server this account can see, which opens its page,
// and the actions this account may take, which do what the button for them
// does. Pure, so what a viewer is offered can be tested without a page.
// ---------------------------------------------------------------------------

import { SERVER_STATES } from './fleet.js'

/**
 * Who is asking and where, as the `when` of an action reads it.
 *
 * @typedef {object} PaletteContext
 * @property {string} view            'fleet' | 'network' | 'server' | 'promql' | 'availability'
 * @property {string} side            'servers' | 'network': the side on screen
 * @property {boolean} canSwitch      whether this account has both sides (hooks/useSide.js)
 * @property {boolean} canWrite
 * @property {boolean} isAdmin         the Super Admin
 * @property {boolean} [adminsServers] the servers side's admin (Super Admin or Server admin); isAdmin when absent
 * @property {boolean} [managesAccounts]  may open Users; canWrite when absent
 * @property {boolean} authRequired
 * @property {boolean} authenticated
 * @property {Set<string>} page       the `data-command` controls on screen
 */

/** Signed in to a backend that has accounts: what the account menu needs. */
const account = (c) => c.authRequired && c.authenticated

/**
 * Every action the palette can offer, one per line, in the order it lists
 * them when nothing is typed.
 *
 *   label  what it says
 *   words  more it answers to, beyond its label
 *   when   whether this caller is offered it - the same rule as the button
 *          it stands for (the comment on each names that button)
 *   run    what it does, given the shell's handlers (Dashboard.jsx
 *          paletteHandlers): go(view), dialog(name), press(command), ...
 *          - and the caller's PaletteContext, for the one entry whose
 *          button differs by role (Users)
 *
 * An entry for a control on one page only - a server's Maintenance and
 * Export data - is offered when that control is on screen (`page`), which is
 * exactly when its own role gate let it render. The control carries
 * `data-command` and `press` clicks it.
 *
 * A new action is one line here, plus its handler if it needs a new one.
 */
export const ACTIONS = [
  { id: 'overview', label: 'Go to the fleet overview', words: 'home servers board', when: () => true, run: (h) => h.go('fleet') },
  // The top bar's Servers | Network switch, for an account that has it.
  { id: 'network', label: 'Network side', words: 'switches routers firewalls devices snmp ports', when: (c) => c.canSwitch && c.side !== 'network', run: (h) => h.side('network') },
  { id: 'servers', label: 'Servers side', words: 'machines hosts fleet', when: (c) => c.canSwitch && c.side === 'network', run: (h) => h.side('servers') },
  { id: 'alerts', label: 'Go to Active alerts', words: 'firing alarms', when: () => true, run: (h) => h.showAlerts() },
  // Sidebar: PromQL, admins only.
  // The rail's Availability item: anyone signed in (Sidebar.jsx).
  { id: 'availability', label: 'Go to Availability', words: 'uptime downtime sla report', when: (c) => c.authenticated, run: (h) => h.go('availability') },
  { id: 'query', label: 'Open the PromQL explorer', words: 'query prometheus graph', when: (c) => c.isAdmin, run: (h) => h.go('promql') },
  { id: 'search', label: 'Search the fleet', words: 'filter find', when: () => true, run: (h) => h.focusSearch() },
  { id: 'refresh', label: 'Refresh now', words: 'reload update', when: () => true, run: (h) => h.refresh() },
  // Sidebar: Add server and Scan network, behind GatedAction (writers).
  { id: 'add', label: 'Add server', words: 'new machine create', when: (c) => c.canWrite && c.side !== 'network', run: (h) => h.dialog('adding') },
  // The network side's Add device, which opens on the kind of device.
  { id: 'add-device', label: 'Add device', words: 'new network switch router firewall create', when: (c) => c.canWrite && c.side === 'network', run: (h) => h.addDevice() },
  // The rail's Scan network, which the network side does not offer.
  { id: 'scan', label: 'Scan network', words: 'discover find exporters', when: (c) => c.canWrite && c.side !== 'network', run: (h) => h.dialog('scanning') },
  // Sidebar: Enrolment codes, the servers side's admin (Super Admin or Server admin).
  { id: 'enrol', label: 'Enrolment codes', words: 'agent install code', when: (c) => c.adminsServers ?? c.isAdmin, run: (h) => h.dialog('enrolling') },
  // Toolbar: Manage domains, behind GatedAction (writers).
  { id: 'domains', label: 'Manage domains', words: 'groups', when: (c) => c.canWrite && c.side !== 'network', run: (h) => h.dialog('managingDomains') },
  // A server's page: Maintenance, Export data and Incident PDF, as rendered there.
  { id: 'maintenance', label: 'Plan maintenance for this server', words: 'silence window downtime', when: (c) => c.page.has('maintenance'), run: (h) => h.press('maintenance') },
  { id: 'export', label: 'Export this server’s data', words: 'download excel workbook report', when: (c) => c.page.has('export-data'), run: (h) => h.press('export-data') },
  // The fleet toolbar's Export data, while the toolbar shows it (FleetExport.jsx).
  { id: 'fleet-export', label: 'Export the fleet’s data', words: 'download excel workbook report all servers', when: (c) => c.page.has('fleet-export'), run: (h) => h.press('fleet-export') },
  // The Availability view's Monthly report, while it shows it (MonthlyReport.jsx).
  { id: 'monthly-report', label: 'Download the monthly availability report', words: 'month excel workbook availability uptime sla management', when: (c) => c.page.has('monthly-report'), run: (h) => h.press('monthly-report') },
  { id: 'incident', label: 'Download the incident PDF', words: 'outage report', when: (c) => c.page.has('incident-pdf'), run: (h) => h.press('incident-pdf') },
  // The page footer's Edit layout, on the overviews and on a server's page.
  { id: 'layout', label: 'Edit layout', words: 'board arrange widgets move resize', when: (c) => c.view === 'fleet' || c.view === 'network' || c.view === 'server', run: (h) => h.editLayout() },
  // User menu: Users for the accounts' managers - the dialog for a side
  // admin or a domain moderator, the admin panel's tab for a Super Admin, as
  // their menus have it - and the Audit log for the Super Admin.
  { id: 'users', label: 'Users', words: 'accounts people', when: (c) => account(c) && (c.managesAccounts ?? c.canWrite), run: (h, c) => (c?.isAdmin ? h.go('admin:users') : h.dialog('managingUsers')) },
  { id: 'audit', label: 'Audit log', words: 'history who changed', when: (c) => account(c) && c.isAdmin, run: (h) => h.go('admin:audit') },
  { id: 'admin', label: 'Open the admin panel', words: 'admin services restart storage backups disk', when: (c) => account(c) && c.isAdmin, run: (h) => h.go('admin:users') },
  { id: 'password', label: 'Change password', words: 'account', when: account, run: (h) => h.dialog('changingPassword') },
  { id: 'signin', label: 'Sign in', words: 'log in login account', when: (c) => c.authRequired && !c.authenticated, run: (h) => h.dialog('signingIn') },
  { id: 'signout', label: 'Sign out', words: 'log out logout', when: account, run: (h) => h.signOut() },
  // User menu: Take the tour, signed in (Tour.jsx).
  { id: 'tour', label: 'Take the tour', words: 'help guide introduction welcome walkthrough', when: (c) => c.authenticated, run: (h) => h.tour() },
  { id: 'shortcuts', label: 'Keyboard shortcuts', words: 'keys help', when: () => true, run: (h) => h.dialog('shortcuts') },
]

/** The actions this caller is offered, in ACTIONS' order. */
export const actionsFor = (context, actions = ACTIONS) => actions.filter((a) => a.when(context))

/**
 * How well `query` matches `text`: a number, higher is better, or 0 for no
 * match.
 *
 * Every word of the query has to be found. Each is scored by the best way it
 * is: the start of the text (4), the start of a word in it (3), anywhere in
 * it (2), or its letters in order with gaps (1) - "vxd" finds "vx-db", "db
 * prod" finds "prod-db-02". Words, not characters, because what people type
 * into a palette is the first letters of the words they remember.
 */
export function matchScore(query, text) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return 1
  const t = String(text || '').toLowerCase()
  if (!t) return 0
  let total = 0
  for (const word of q.split(/\s+/)) {
    const score = wordScore(word, t)
    if (!score) return 0
    total += score
  }
  return total
}

// Word boundaries: anything that is not a letter or a digit.
const BOUNDARY = /[^\p{L}\p{N}]/u

function wordScore(word, text) {
  if (text.startsWith(word)) return 4
  let at = text.indexOf(word)
  if (at > 0) {
    // A later occurrence may be the one at a word start.
    while (at > 0) {
      if (BOUNDARY.test(text[at - 1])) return 3
      at = text.indexOf(word, at + 1)
    }
    return 2
  }
  let i = 0
  for (const ch of text) {
    if (ch === word[i]) i += 1
    if (i === word.length) return 1
  }
  return 0
}

/**
 * A server as a palette entry. What it answers to is what the search box
 * does, plus the hostname: the name, every address as the inventory returned
 * it (so an address the API withheld from this caller is not searchable
 * either), the OS and the domain's name.
 */
function serverEntry(server, domainName, recent) {
  const parked = SERVER_STATES[server.state]?.label || null
  const detail = [server.hostname && server.hostname !== server.name ? server.hostname : null, ...(server.addresses || [])]
    .filter(Boolean)
    .slice(0, 3)
    .join(' · ')
  return {
    key: `server:${server.id}`,
    kind: 'server',
    id: server.id,
    label: server.name,
    detail: parked ? (detail ? `${detail} · ${parked}` : parked) : detail,
    group: recent ? 'Recent' : 'Server',
    text: [server.name, server.hostname, ...(server.addresses || []), server.os, domainName].filter(Boolean).join(' '),
    recent,
    parked: Boolean(parked),
  }
}

const actionEntry = (action) => ({
  key: `action:${action.id}`,
  kind: 'action',
  id: action.id,
  label: action.label,
  detail: '',
  group: 'Action',
  text: `${action.label} ${action.words || ''}`,
  action,
})

/** At most this many entries are drawn; the rest are a narrower query away. */
export const MAX_RESULTS = 50

/**
 * The palette's list for what has been typed.
 *
 * Nothing typed: the recently opened servers, then every action on offer,
 * then the rest of the fleet (live machines before parked ones). Something
 * typed: every entry that matches, best first; a recent server wins a tie,
 * and a label match beats one on an address or a keyword.
 *
 * @param fleet    the inventory as this account sees it
 * @param recent   server ids, newest first (hooks/useRecentServers.js)
 * @param actions  the actions on offer (actionsFor)
 */
export function paletteEntries({ fleet = [], domains = [], recent = [], actions = [], query = '' }) {
  const domainName = new Map(domains.map((d) => [d.id, d.name]))
  const byId = new Map(fleet.map((s) => [s.id, s]))
  const recentIds = recent.filter((id) => byId.has(id))
  const recentSet = new Set(recentIds)
  const recents = recentIds.map((id) => serverEntry(byId.get(id), domainName.get(byId.get(id).domain), true))
  const others = fleet
    .filter((s) => !recentSet.has(s.id))
    .map((s) => serverEntry(s, domainName.get(s.domain), false))
    .sort((a, b) => Number(a.parked) - Number(b.parked) || a.label.localeCompare(b.label))
  const acts = actions.map(actionEntry)

  const q = String(query || '').trim()
  if (!q) return [...recents, ...acts, ...others].slice(0, MAX_RESULTS)

  const order = [...recents, ...acts, ...others]
  return order
    .map((entry, index) => {
      const onLabel = matchScore(q, entry.label)
      const score = Math.max(onLabel ? onLabel + 0.5 : 0, matchScore(q, entry.text))
      return { entry, index, score: score ? score + (entry.recent ? 0.25 : 0) : 0 }
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, MAX_RESULTS)
    .map((m) => m.entry)
}

/** The `data-command` controls on screen, for the actions that press one. */
export function commandsOnPage(doc) {
  if (!doc?.querySelectorAll) return new Set()
  return new Set(Array.from(doc.querySelectorAll('[data-command]:not([disabled])'), (el) => el.getAttribute('data-command')))
}
