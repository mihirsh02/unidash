// ---------------------------------------------------------------------------
// Client for the UniDash auth endpoints (backend/app/auth/)
// ---------------------------------------------------------------------------
// The session lives in an HttpOnly cookie, which means this module never sees
// the token and cannot leak it: there is nothing to read out of localStorage
// and nothing for an XSS bug to steal. The browser attaches it, the backend
// verifies its signature.
//
// `credentials: 'same-origin'` is fetch's default, stated here so the choice
// is visible. It sends the cookie on same-origin requests only - which is
// enough because the API is always reached through a same-origin path
// (`/api`, proxied by Vite in dev and by nginx in deploy/). It does NOT keep
// the cookie across origins: if the API were ever served from another host,
// this would drop the cookie exactly as the default does, and only
// `credentials: 'include'` (plus CORS with credentials on the backend) would
// carry it. Keep the proxy; do not point API_PATH at another origin.
// ---------------------------------------------------------------------------

// With its extension, so the module also loads under plain Node for tests/.
import { API_PATH } from '../config.js'
import { withBackground } from './background.js'
import { JSON_HEADERS, jsonOrNull, send } from './http.js'

export class AuthError extends Error {
  constructor(message, { status = null } = {}) {
    super(message)
    this.name = 'AuthError'
    this.status = status
  }
}

async function request(path, { background = false, ...options } = {}) {
  const response = await send(
    `${API_PATH}${path}`,
    { credentials: 'same-origin', headers: withBackground(JSON_HEADERS, background), ...options },
    () => new AuthError('Cannot reach the UniDash API')
  )
  const body = await jsonOrNull(response)
  if (!response.ok) {
    throw new AuthError(body?.detail || `HTTP ${response.status}`, { status: response.status })
  }
  return body
}

/**
 * Who is signed in, and whether signing in is required at all.
 *
 * `auth_required` is false when the backend has no users configured. The UI
 * uses it to decide whether to offer a sign-in at all — a login button with
 * nothing behind it would be a lie. `writes_open` says whether anonymous
 * writes are explicitly allowed on such a backend; only then does an unsigned
 * browser get the write controls (see useAuth's canWrite).
 *
 * Unmarked by default, because the keepalive is the one request whose whole
 * job is to renew the session. `background` is for the re-checks a timer or a
 * failed poll sends, which must only ask, never extend (lib/background.js).
 */
export const fetchSession = (signal, { background = false } = {}) =>
  request('/auth/session', { signal, background })

export const login = (username, password) =>
  request('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) })

export const logout = () => request('/auth/logout', { method: 'POST' })

/**
 * Change your own password.
 *
 * The current password is required even though a session is already open: a
 * session is what an unattended browser leaves behind. Succeeding invalidates
 * every other session and re-cookies this one.
 */
export const changePassword = (currentPassword, newPassword) =>
  request('/auth/password', {
    method: 'POST',
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  })

// --- Users and roles -------------------------------------------------------
// Admin-only, every one of them: the server answers 403 for a viewer whatever
// the dashboard chooses to show.

/** Every account, without password hashes. */
export const fetchUsers = (signal) => request('/users', { signal })

/** Create an account. `domains` is ignored by the server for an admin. */
export const createUser = (user) =>
  request('/users', { method: 'POST', body: JSON.stringify(user) })

/**
 * Amend an account: its role, its granted domains, or its password.
 *
 * An admin resetting someone else's password does not need the old one - that
 * is what makes it a reset. Changing your OWN still goes through
 * changePassword above, which proves you know the current one.
 */
export const updateUser = (username, changes) =>
  request(`/users/${encodeURIComponent(username)}`, {
    method: 'PATCH',
    body: JSON.stringify(changes),
  })

export const deleteUser = (username) =>
  request(`/users/${encodeURIComponent(username)}`, { method: 'DELETE' })

/**
 * Create the very first admin, on an install that has no accounts at all.
 *
 * Open by necessity and guarded by the one condition that cannot be faked
 * from outside: the users table being empty. The server answers 409 for ever
 * once any account exists. Signs the new admin straight in.
 */
export const createFirstAdmin = (username, password) =>
  request('/auth/setup', { method: 'POST', body: JSON.stringify({ username, password }) })
