// ---------------------------------------------------------------------------
// What the session state becomes, and what it permits
// ---------------------------------------------------------------------------
// Out of useAuth so the rules can be tested without React. The hook owns the
// timers and the context; everything that decides what a person may do lives
// here.
// ---------------------------------------------------------------------------

/**
 * The state before the session has been asked, and after it has answered
 * that nobody is signed in. `known` is false until an answer has arrived at
 * least once.
 */
export const ANONYMOUS = {
  loading: true,
  known: false,
  authenticated: false,
  user: null,
  role: null,
  canWriteAccount: true,
  isDomainAdminAccount: false,
  // A Server admin or a Network admin - `side` says which (lib/accountRoles.js).
  isSideAdminAccount: false,
  // Domain ids a viewer was granted. Empty for an admin, who is not limited
  // to a list - see the backend's Principal.scope().
  domains: [],
  // Granted every domain, present and future - a flag, not a list, so it
  // stays true when a domain is added. False for an admin, whose scope is
  // unlimited by role rather than by grant.
  allDomainsAccount: false,
  // Which half of the inventory: 'servers', 'network', or 'all' for an admin.
  // null until a session has answered.
  side: null,
  authRequired: false,
  // The server hides everything from signed-out visitors
  // (UNIDASH_PROTECT_READS). AuthGate shows the sign-in page instead of an
  // empty dashboard.
  readsProtected: false,
  writesOpen: false,
  // When this account last changed its own password. null means never, which
  // the change-password screen shows as nothing rather than as a date.
  passwordChangedAt: null,
  // No accounts exist yet and the database is reachable: the dashboard shows
  // its one-time setup screen instead of a sign-in it cannot satisfy.
  setupRequired: false,
  // Accounts are being read from the JSON mirror because Postgres is down.
  // Everything is read-only until it is back.
  degraded: false,
  apiUnreachable: false,
  error: null,
}

const SIDES = ['servers', 'network', 'both', 'all']

/**
 * The account's side, as the session names it. A backend from before sides
 * sends none: every account it knows is on the servers side, and one it
 * calls an admin is on both.
 */
function sideOf(session) {
  if (SIDES.includes(session?.side)) return session.side
  return session?.is_admin === false ? 'servers' : 'all'
}

/** The state for an answer from GET /api/auth/session. */
export function sessionFromResponse(session) {
  return {
    loading: false,
    known: true,
    authenticated: Boolean(session?.authenticated),
    user: session?.user || null,
    // An older backend sends neither, which reads as "not a viewer": the
    // roles did not exist there, so every account it knows is an admin.
    role: session?.role || null,
    isAdminAccount: session?.is_admin !== false,
    // An older backend sends neither field. Falling back to is_admin keeps
    // this build working against it: what it called an admin could write.
    canWriteAccount: session?.can_write ?? session?.is_admin !== false,
    isDomainAdminAccount: session?.is_domain_admin === true,
    // Its own flag from the API, or the role for a backend that sends the
    // role and not yet the flag. Never gained from is_admin: a side admin is
    // exactly the account that is not one.
    isSideAdminAccount: session?.is_side_admin === true || session?.role === 'side_admin',
    domains: Array.isArray(session?.domains) ? session.domains : [],
    allDomainsAccount: session?.all_domains === true,
    side: sideOf(session),
    // Absent on an older backend, which reads the same as never changed -
    // and the screen simply says nothing, which is the right answer when
    // the truth is not known either way.
    passwordChangedAt: session?.password_changed_at || null,
    authRequired: Boolean(session?.auth_required),
    readsProtected: Boolean(session?.protect_reads),
    setupRequired: Boolean(session?.setup_required),
    degraded: Boolean(session?.degraded),
    // True only when the backend says anonymous writes are allowed. Absent
    // (an older backend) reads as false, so the write controls hide until
    // the backend that sends it is deployed - see README.
    writesOpen: Boolean(session?.writes_open),
    apiUnreachable: false,
    error: null,
  }
}

/**
 * The state after the session could not be asked at all.
 *
 * The API being unreachable is not the same as being signed out. It used to
 * be treated as exactly that - one failed keepalive and the page was anonymous,
 * the keepalive torn down with nothing left to retry, and (because an
 * anonymous state on a backend "without accounts" reads as an admin) the
 * admin controls appeared and the exporter ports were unmasked until the page
 * was reloaded. Now whatever was known is kept and marked unreachable; the
 * hook keeps asking until the API answers. With nothing known yet it is the
 * anonymous state, marked the same way - see accessOf for why that grants
 * nothing.
 */
export function sessionAfterFailure(prev, message) {
  if (prev?.known) return { ...prev, loading: false, apiUnreachable: true, error: message }
  return { ...ANONYMOUS, loading: false, apiUnreachable: true, error: message }
}

/**
 * Does `next` say exactly what `prev` does? Field by field, and a list (the
 * granted domains) by what it holds rather than by which array it is: every
 * answer is a new object with a new array in it, even when nothing changed.
 *
 * The session is asked again on the minute's keepalive and on every window
 * focus, and nearly every time the answer is the same. Replacing the state
 * with an equal copy re-rendered the whole signed-in tree and handed the
 * tour a new list of steps, which scrolled the step on screen into view again
 * mid-tour; keeping the old object when this says they are the same makes
 * the re-check a no-op for React.
 */
export function sameSession(prev, next) {
  if (prev === next) return true
  if (!prev || !next) return false
  const keys = Object.keys(next)
  if (keys.length !== Object.keys(prev).length) return false
  return keys.every((key) => {
    const a = prev[key]
    const b = next[key]
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i])
    return Object.is(a, b)
  })
}

/**
 * What the state permits. The one place a failure could have granted
 * something, so every answer here is "no" unless a real session said "yes".
 */
export function accessOf(state) {
  // Unknown is not the same as permitted: still in flight, or never answered.
  // The first version read the initial `authRequired: false` as "no accounts
  // exist, so everyone is an admin", and every first paint showed the
  // admin-only controls for a few hundred milliseconds.
  const known = !state.loading && state.known
  // Read-only while the API is not answering: nothing written now could be
  // stored, and a degraded database means the same for everyone.
  const writable = known && !state.apiUnreachable && !state.degraded
  const isAdmin = known && (state.authenticated ? state.isAdminAccount !== false : !state.authRequired)
  const isSideAdmin = Boolean(state.authenticated) && state.isSideAdminAccount === true
  return {
    // Signed in with an account that may write, or a backend that needs no
    // sign-in AND has opened writes to anonymous browsers. A viewer is signed
    // in and still cannot write; the server refuses it either way.
    canWrite:
      writable &&
      ((state.authenticated && state.canWriteAccount !== false) ||
        (!state.authRequired && state.writesOpen)),
    // The GLOBAL admin: both sides, the audit log, the stack's health and
    // settings, the PromQL explorer, the exporter ports. A side admin or a
    // domain moderator is not one, and the server agrees - see require_admin in
    // backend/app/auth/gates.py. Kept through an outage when a real session
    // said so - never gained from one.
    isAdmin,
    isDomainAdmin: Boolean(state.authenticated) && state.isDomainAdminAccount,
    // A Server admin or a Network admin: everything the super admin may do
    // to its side's machines, and its side's accounts below it.
    isSideAdmin,
    // The admin of the servers side: the super admin or the Server admin.
    // What the domain list, a domain's maintenance windows and the
    // enrolment codes ask - the API's require_servers_admin. The same
    // question for the network side is `isAdmin || isSideAdmin` on a network
    // session; nothing on screen needs it apart from canWrite yet.
    adminsServers: isAdmin || (isSideAdmin && state.side === 'servers'),
    // Holds every domain. What the grant picker reads to decide whether this
    // account may hand on "every domain" itself, and is offered every domain
    // to hand on. Not the same as isAdmin: a domain moderator can hold this.
    holdsAllDomains: Boolean(state.authenticated) && state.allDomainsAccount,
    // May open the Users dialog: the super admin, a side admin (its side's
    // accounts below it), and a domain moderator (the viewers in its domains).
    // A network account below the Network admin manages nobody - a domain
    // admin there would have no domains to hold viewers in, and the API
    // refuses it the account routes (require_user_admin).
    managesAccounts:
      writable &&
      ((state.authenticated &&
        state.canWriteAccount !== false &&
        (state.side !== 'network' || isSideAdmin)) ||
        (!state.authRequired && state.writesOpen)),
    // Signed in and able to change nothing. A domain moderator is NOT a viewer,
    // which is why this asks about writing rather than about being an admin.
    isViewer: Boolean(state.authenticated) && state.canWriteAccount === false,
  }
}
