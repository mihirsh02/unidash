/**
 * "The server just said 401" - told to whoever is keeping the session.
 *
 * The session is checked when the page loads, when the tab regains focus and
 * on a keepalive after somebody has used the page. None of those fires for a
 * wall display nobody touches. Its session can end (the 12-hour ceiling, a
 * password change, the account deleted) while every poll behind it starts
 * coming back 401 - and the fetch layer kept the last good data on screen, so
 * the page went on showing green cards, and admin controls, for hours after
 * it had stopped being signed in.
 *
 * So every fetch that gets a 401 calls this, and useAuth re-asks the session
 * (throttled there). A plain window event rather than an import of the hook:
 * the fetch modules are plain JavaScript, tested without React.
 */
export const UNAUTHORIZED_EVENT = 'unidash:unauthorized'

/** What a 401 on a read means, in words rather than as a status code. */
export const SIGNED_OUT = 'Sign in to see this'

export function reportUnauthorized() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
  }
}
