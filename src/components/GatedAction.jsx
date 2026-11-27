/**
 * Wraps a control that changes the fleet.
 *
 * Signed out (when the backend requires a sign-in), the control is not shown
 * at all. Earlier versions greyed it out with a "sign in to make changes"
 * hint, which put a row of dead buttons in front of everyone who only reads
 * the wall - a monitoring screen is mostly looked at, not operated, and the
 * people operating it know where the Sign in button is. When the action is
 * allowed this adds nothing, so nothing has to be unwrapped later.
 *
 * Because a gated control is never rendered while gated, the controls inside
 * carry no `disabled={!canWrite}` and no sign-in title of their own: those
 * branches could never run. Their titles say what the control does, and
 * `disabled` is reserved for reasons that hold while signed in (a request in
 * flight, a list with one entry that cannot be emptied).
 */
export default function GatedAction({ gated, children }) {
  if (gated) return null
  return children
}
