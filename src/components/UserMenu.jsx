import { useRef, useState } from 'react'
import useAuth from '../hooks/useAuth'
import useDismiss from '../hooks/useDismiss'
import ConfigCount from './ConfigCount'
import { ChevronIcon } from './Icons'
import { accountRoleLabel } from '../lib/accountRoles'

/**
 * Who you are, top right, where a web application puts it.
 *
 * Signed out it is a sign-in button; signed in it is the username with a menu
 * behind it. "Switch account" signs out and reopens the sign-in dialog in one
 * step, because the alternative — sign out, find the button again, sign in — is
 * the same intent expressed as three.
 *
 * Renders nothing when the backend has no accounts: a menu offering to sign in
 * to something that has no users would be a lie.
 */
const firstName = (u) => {
  const first = u.split('.')[0]
  return first.slice(0, 1).toUpperCase() + first.slice(1)
}

export default function UserMenu({ onSignIn, onChangePassword, onAdminPanel, onManageUsers, onTour, configProblems = null }) {
  const { loading, authRequired, authenticated, user, role, side, signOut } = useAuth()
  const [open, setOpen] = useState(false)
  // The role as the Users list names it (lib/accountRoles.js); empty for a
  // backend that sends none.
  const label = role ? accountRoleLabel(role, side) : ''
  const rootRef = useRef(null)

  useDismiss(open, setOpen, rootRef, { escapeOn: window })

  // The slot is always there, sized for the Sign in button, so the controls
  // to its left do not slide when the session answer arrives a moment after
  // first paint. Empty while loading; empty for good on a backend with no
  // accounts, where a sign-in button would be a lie.
  if (loading || !authRequired) return <div className="user-slot" aria-hidden="true" />

  if (!authenticated) {
    return (
      <div className="user-slot">
        <button type="button" className="ghost-btn user-signin" onClick={onSignIn}>
          Sign in
        </button>
      </div>
    )
  }

  const choose = (action) => {
    setOpen(false)
    action()
  }

  return (
    <div className="user-slot">
    <div className="user-menu" ref={rootRef}>
      <button
        type="button"
        className={`user-menu-button ${open ? 'open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={label ? `Signed in as ${user} · ${label}` : `Signed in as ${user}`}
      >
        <span className="user-avatar" aria-hidden="true">
          {user.slice(0, 1).toUpperCase()}
        </span>
        {/* Accounts are firstname.lastname; the button shows the first name with
            a capital. The account itself, the title and the menu's label keep
            the full name as typed. */}
        <span className="user-name">{firstName(user)}</span>
        <ChevronIcon />
      </button>

      {open && (
        <div className="user-menu-list" role="menu" aria-label={label ? `${user}, ${label}` : user}>
          {/* What this account is, at the top of its own menu: "Server admin"
              says more about what is on screen than any one button does.
              Hidden from the accessibility tree, where a menu holds menu
              items only; the menu's name says it instead. */}
          {label && (
            <div className="user-menu-role" aria-hidden="true">
              {label}
            </div>
          )}
          <button
            type="button"
            role="menuitem"
            className="user-menu-item"
            onClick={() => choose(onChangePassword)}
          >
            Change password
          </button>
          {/* The Super Admin's panel: users, the audit log, the services,
              the monitoring stack and the storage (AdminPage). Hidden from
              everyone else. With the count of configuration problems the
              API reports, when there are any: the stack tab lists them. */}
          {onAdminPanel && (
            <button
              type="button"
              role="menuitem"
              className={`user-menu-item${configProblems?.length ? ' user-menu-item--count' : ''}`}
              onClick={() => choose(onAdminPanel)}
            >
              Admin panel
              <ConfigCount problems={configProblems} />
            </button>
          )}
          {/* A side admin's and a domain moderator's (a Super Admin's Users is a
              tab of the admin panel). Hidden rather than disabled because a
              viewer has no route to it at all - /api/users answers 403. */}
          {onManageUsers && (
            <button
              type="button"
              role="menuitem"
              className="user-menu-item"
              onClick={() => choose(onManageUsers)}
            >
              Users
            </button>
          )}
          {/* The first-run tour again, whenever it is wanted (Tour.jsx). */}
          {onTour && (
            <button type="button" role="menuitem" className="user-menu-item" onClick={() => choose(onTour)}>
              Take the tour
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="user-menu-item"
            onClick={() =>
              choose(async () => {
                await signOut()
                onSignIn()
              })
            }
          >
            Switch account
          </button>
          <button
            type="button"
            role="menuitem"
            className="user-menu-item user-menu-item--danger"
            onClick={() => choose(signOut)}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
    </div>
  )
}
