// ---------------------------------------------------------------------------
// Account roles: what each is called, and which ones a caller may hand out
// ---------------------------------------------------------------------------
// The owner's words: "super admin -> choose between server and network >
// server and network admin respectively; server admin > domain moderator >
// viewer". Four role ids, as the API stores them (backend/app/users.py):
//
//   admin         the Super Admin - both sides, everything
//   side_admin    the admin of ONE side: "Server admin" on the servers side,
//                 "Network admin" on the network side. One id; the side says
//                 which, so the label always needs both
//   domain_admin  the servers in the domains it is granted
//   viewer        looks, changes nothing
//
// Not the server roles in lib/thresholds.js (general, database, file, web) -
// those say what a MACHINE is for. These say what a person may do. Pure, so
// the Users dialog, the audit log and the user menu all read one copy.
// ---------------------------------------------------------------------------

/** The account role ids, most privileged first. */
const ACCOUNT_ROLES = Object.freeze(['admin', 'side_admin', 'domain_admin', 'viewer'])

/** Is `value` an account role id (and not, say, a server's role)? */
export const isAccountRole = (value) => ACCOUNT_ROLES.includes(value)

/**
 * A role as people read it. The side admin is named for its side; so is a
 * network domain moderator, which is what the network side's admin was stored as
 * before schema v12 and could still arrive from an old mirror.
 *
 * "Super Admin" rather than "Admin", so the difference from the other admins
 * is legible in a list where the words would otherwise start the same. The
 * id in the database is still `admin`: renaming it would mean another
 * migration, and would break every existing row, for a label.
 */
export function accountRoleLabel(role, side) {
  if (role === 'admin') return 'Super Admin'
  if (role === 'side_admin') return side === 'network' ? 'Network admin' : 'Server admin'
  if (role === 'domain_admin') return side === 'network' ? 'Network admin' : 'Domain moderator'
  if (role === 'viewer') return 'Viewer'
  return role || ''
}

/** The roles each side has, highest first - the API's users.ROLES_ON_SIDE. */
export const ROLES_ON_SIDE = Object.freeze({
  servers: Object.freeze(['side_admin', 'domain_admin', 'viewer']),
  network: Object.freeze(['side_admin', 'viewer']),
  // A viewer of both sides: its domains' servers and every network device.
  both: Object.freeze(['viewer']),
})

/**
 * The roles `caller` may give an account on `side`, lowest first - the order
 * the role select lists them in, so the default (Viewer) is the first option.
 * The API's accounts._guard_creates, as a list:
 *
 *   Super Admin    every role on either side, and Super Admin itself as a
 *                  choice of its own, `all` - both sides, which is what a
 *                  Super Admin is (the owner: "option to create more super
 *                  admins"; it used to be the last role on the servers form,
 *                  where nobody looked for it)
 *   Server admin   Domain moderator and Viewer, on the servers side
 *   Network admin  Viewer, on the network side
 *   Domain moderator   Viewer, on the servers side
 *
 * Empty for a side the caller cannot make accounts on. A courtesy: the API
 * refuses anything else whatever this offers.
 *
 * @param caller  { isAdmin, isSideAdmin, side } - lib/session.js accessOf and the session's side
 */
export function rolesToGive({ isAdmin = false, isSideAdmin = false, side: callerSide } = {}, side) {
  if (side === 'all') return isAdmin ? ['admin'] : []
  if (!ROLES_ON_SIDE[side]) return []
  if (side === 'both') return isAdmin ? ['viewer'] : []
  if (isAdmin) return side === 'servers' ? ['viewer', 'domain_admin', 'side_admin'] : ['viewer', 'side_admin']
  if (callerSide !== side) return []
  if (isSideAdmin) return side === 'servers' ? ['viewer', 'domain_admin'] : ['viewer']
  return side === 'servers' ? ['viewer'] : []
}

/**
 * The roles scoped by a grant of domains: a servers-side domain moderator or
 * viewer. A Super Admin and a side admin hold their reach by role and keep
 * no grant (users.py); a network account has no domains, whatever its role.
 * Written once rather than as `role === 'viewer'` in several places, which
 * is what would silently leave a role with no way to be given a domain.
 */
const SCOPED = ['viewer', 'domain_admin']
export const isScopedRole = (role, side = 'servers') => (side === 'servers' || side === 'both') && SCOPED.includes(role)

/** What an account of this role on this side reaches, in a few words. */
export function reachOf(role, side) {
  if (role === 'admin') return 'every server and network device'
  if (side === 'network') return 'every network device'
  if (role === 'side_admin') return 'every server'
  return null
}
