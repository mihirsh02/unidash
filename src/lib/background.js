// ---------------------------------------------------------------------------
// "Nobody asked for this one" - the mark on a request the page made by itself
// ---------------------------------------------------------------------------
// The backend ends a session ten minutes after its last authenticated request,
// and used to renew the cookie on every one of them. The page polls: the fleet,
// the targets, the alerts, the inventory, a dozen requests a tick. So an open
// tab renewed itself forever and the idle timeout never fired - an admin
// console left open on a desk stayed signed in until the 12-hour ceiling.
//
// Every request a timer or the refresh clock sends now carries this header,
// and the API answers it without renewing the cookie. What renews a session is
// somebody using the page: a write, a sign-in, and useAuth's keepalive, which
// only fires after a real click or keystroke. Those go out unmarked.
//
// Marking too much is the safe direction. A read somebody did ask for (the
// PromQL explorer's Run button) that goes out marked costs nothing, because
// the click that sent it also counts as activity and the keepalive renews
// within a minute. Marking too little is the bug this exists to fix.
// ---------------------------------------------------------------------------

export const BACKGROUND_HEADER = 'X-UniDash-Background'

/**
 * `headers` with the background mark added when `background` is true, and
 * returned as it is otherwise. A new object either way it changes, so a
 * caller's shared constant is never mutated.
 */
export function withBackground(headers, background = true) {
  return background ? { ...headers, [BACKGROUND_HEADER]: '1' } : headers
}
