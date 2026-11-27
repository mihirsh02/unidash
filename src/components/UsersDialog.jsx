import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createUser, deleteUser, fetchUsers, updateUser } from '../lib/auth'
import { generate, isAcceptable } from '../lib/password'
import useAuth from '../hooks/useAuth'
import PasswordField from './PasswordField'
import DomainPicker from './DomainPicker'
import { ChevronIcon, KeyIcon, PlusIcon, RouterIcon, SearchIcon, ServerIcon, TrashIcon } from './Icons'
import Modal from './Modal'
import { ROLES_ON_SIDE, accountRoleLabel, isScopedRole, reachOf, rolesToGive } from '../lib/accountRoles'

/**
 * Accounts and what each one may see. Super admins, side admins and domain
 * admins.
 *
 * Every account below a Super Admin is on one SIDE of the inventory:
 *
 *   servers  a Server admin (every server, the domain list, and the domain
 *            admins and viewers), a Domain moderator or a Viewer - the last two
 *            scoped to the domains ticked for them (or every server). None
 *            is ever shown a network device
 *   network  every network device and nothing else. Network devices are not
 *            filed in domains, so there is no domain step: a Network admin
 *            changes them and manages the network viewers, a Viewer only
 *            looks
 *
 * A Super Admin is on both and is never asked. So when a Super Admin adds an
 * account the first choice is the side, and the rest of the form is that
 * side's - the owner's "choose between server and network" - with that
 * side's roles: Server admin, Domain moderator, Viewer; or Network admin, Viewer.
 * Everyone else below it is on one side already, is not offered the choice,
 * and is offered only the roles below it there (lib/accountRoles.js
 * rolesToGive): a Server admin makes Domain moderators and Viewers, a Network
 * admin Viewers, a Domain moderator Viewers in its own domains. The API sends
 * each of them only the accounts it manages.
 *
 * A servers grant is a set of domains rather than a set of servers, so a
 * machine moved into a domain is visible to its viewers immediately and
 * nobody has to remember to re-grant anything. A server with NO domain is
 * Super Admin only: a machine that has just been discovered should not appear
 * to everyone before someone decides where it belongs.
 *
 * The password fields here are a reset, not a change: an admin setting
 * somebody else's password does not have to know the old one. Changing your
 * own still goes through the password dialog, which does.
 */
// The labels, and which roles each caller may hand out, are lib/accountRoles.js's:
// the audit log and the user menu name roles too, and must say the same words.
const roleLabel = accountRoleLabel

const SIDES = {
  servers: {
    label: 'Servers',
    blurb: 'Windows and Linux machines, scoped to the domains you choose.',
    Icon: ServerIcon,
  },
  network: {
    label: 'Network',
    blurb: 'Every network device - switches, routers, firewalls and the rest. No domains.',
    Icon: RouterIcon,
  },
  both: {
    label: 'Servers and network',
    blurb: 'A viewer of both: the servers in the domains you choose, and every network device. Changes nothing.',
    Icon: ServerIcon,
  },
}

/** What a Super Admin chooses first for a new account: a side, or both -
 *  another Super Admin (the owner: "option to create more super admins"). */
const CHOICES = {
  ...SIDES,
  all: {
    label: 'Super admin',
    blurb: 'Both sides: every server and network device, every account, the audit log and the stack.',
    Icon: KeyIcon,
  },
}

/** The side an account row is on, as this dialog handles it: an admin's
 *  "all" is not a side it can be moved from, and an older backend sends
 *  none, which was the servers side. */
const sideOfRow = (u) => (['network', 'both', 'all'].includes(u.side) ? u.side : 'servers')

/** The date an account was made, spelled out. Long month and a year, because
 *  an account outlives the year it was made in and "20 Sep" would be a guess
 *  by the following January. An unparseable value reads as absent rather than
 *  as "Invalid Date". */
function formatCreated(iso) {
  const when = new Date(iso)
  if (Number.isNaN(when.getTime())) return 'an unknown date'
  return when.toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' })
}

/** A grant with nothing in it: neither every domain nor any one of them. */
const NO_GRANT = { all: false, ids: [] }
const isEmptyGrant = (g) => !g.all && g.ids.length === 0

// The domain moderator and the viewer are scoped to the domains they are granted,
// so each gets the grant picker; the Super Admin and the Server admin hold
// their reach by role. A network account has no domains, whatever its role,
// and a new account whose side is not chosen yet has no domain step to show.
const isScoped = isScopedRole

/** Does this account need a grant it has not been given? The server refuses
 *  it too; this says so sooner. */
const needsGrant = (role, side, grant) => isScoped(role, side) && isEmptyGrant(grant)

/**
 * The first question a Super Admin is asked about a new account: which side.
 * Two radios, drawn as two large options with a line each, so the choice is
 * one keyboard stop (arrows move between them) and a screen reader hears a
 * group with a name rather than two loose buttons.
 */
function SideChoice({ value, onChange, disabled, firstRef }) {
  return (
    <fieldset className="user-sides">
      <legend className="field-label">What kind of account?</legend>
      <div className="user-sides-options">
        {Object.entries(CHOICES).map(([key, { label, blurb, Icon }], i) => (
          <label key={key} className={`user-side-option user-side-option--${key}`}>
            <input
              type="radio"
              name="new-side"
              value={key}
              checked={value === key}
              onChange={() => onChange(key)}
              disabled={disabled}
              ref={i === 0 ? firstRef : undefined}
            />
            <span className="user-side-title">
              <Icon />
              {label}
            </span>
            <span className="user-side-blurb">{blurb}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}

/**
 * An existing account's side, in its editor, with the one way to change it.
 *
 * Changing it is allowed, behind a confirmation that says what goes: moving a
 * servers account to the network side drops every domain it holds, and either
 * move signs it out everywhere. The alternative - read-only, and a new
 * account for the other side - would lose the account's name and history in
 * the audit log for a change the API can make in one checked step. The move
 * lands in the draft, not the database: Save sends it, and moving to the
 * servers side still needs the domains the form then asks for.
 */
function EditSide({ user, draft, setDraft, canMove, disabled, domainName }) {
  const [asking, setAsking] = useState(false)
  const toggleRef = useRef(null)
  const confirmRef = useRef(null)
  const wasAsking = useRef(false)
  useEffect(() => {
    // Into the question when it opens, and back to the button that asked it
    // when it closes, so a keyboard user is never left on a control that has
    // just gone.
    if (asking) confirmRef.current?.focus()
    else if (wasAsking.current) toggleRef.current?.focus()
    wasAsking.current = asking
  }, [asking])

  if (draft.role === 'admin') {
    return <span className="user-edit-side">Both sides — a Super Admin sees every server and every network device.</span>
  }
  const side = draft.side
  const other = side === 'network' ? 'servers' : 'network'
  const held = (user.domains || []).map(domainName)
  const moved = side !== (sideOfRow(user) === 'all' ? 'servers' : sideOfRow(user))

  if (asking) {
    return (
      <span className="user-edit-side user-edit-side--confirm" role="group" aria-label={`Move ${user.username}`}>
        <span className="user-edit-side-text">
          {other === 'network'
            ? `Move ${user.username} to the network side? It will see every network device and no servers, and it loses ${
                user.all_domains
                  ? 'its grant of every server'
                  : held.length
                    ? `its domains (${held.join(', ')})`
                    : 'its domain grants'
              }.`
            : `Move ${user.username} to the servers side? It will see no network devices, only the domains you choose next.`}{' '}
          It is signed out everywhere when you save.
        </span>
        <button
          type="button"
          className="ghost-btn danger-btn"
          ref={confirmRef}
          disabled={disabled}
          onClick={() => {
            setDraft((d) => ({
              ...d,
              side: other,
              // What the other side cannot hold goes now, so the form shows
              // exactly what Save will send: the grant, and a role that side
              // does not have - a domain moderator, on the network side, which
              // becomes a Viewer until somebody picks otherwise. The lower
              // of the two, so a move never promotes by accident.
              role: ROLES_ON_SIDE[other].includes(d.role) ? d.role : 'viewer',
              grant: NO_GRANT,
            }))
            setAsking(false)
          }}
        >
          Move to {SIDES[other].label.toLowerCase()}
        </button>
        <button type="button" className="ghost-btn" onClick={() => setAsking(false)} disabled={disabled}>
          Keep {SIDES[side].label.toLowerCase()}
        </button>
      </span>
    )
  }
  return (
    <span className="user-edit-side">
      <span className={`user-side-chip user-side-chip--${side}`}>{SIDES[side].label}</span>
      {moved && <span className="user-edit-side-text">Moves when you save.</span>}
      {canMove && draft.role === 'viewer' && side !== 'network' && (
        <label className="user-edit-both">
          <input
            type="checkbox"
            name="both-sides"
            checked={side === 'both'}
            disabled={disabled}
            onChange={(e) => setDraft((d) => ({ ...d, side: e.target.checked ? 'both' : 'servers' }))}
          />
          Also sees every network device
        </label>
      )}
      {canMove && (
        <button type="button" className="ghost-btn" ref={toggleRef} disabled={disabled} onClick={() => setAsking(true)}>
          Move to {SIDES[other].label.toLowerCase()}…
        </button>
      )}
    </span>
  )
}

/**
 * The dialog's frame, or - `embedded`, as a tab of the admin panel - a plain
 * section in the page with the same body: one copy of the content, two ways
 * to show it.
 */
function Frame({ embedded, title, titleId, className, onClose, children }) {
  if (!embedded) {
    return (
      <Modal title={title} titleId={titleId} className={className} onClose={onClose}>
        {children}
      </Modal>
    )
  }
  return (
    <section className={`admin-embed ${className}`} aria-labelledby={titleId}>
      <h2 id={titleId} className="visually-hidden">
        {title}
      </h2>
      {children}
    </section>
  )
}

export default function UsersDialog({ domains: catalogue, onClose, currentUser, embedded = false }) {
  const { isAdmin, isSideAdmin, side: mySide, domains: myDomains, holdsAllDomains } = useAuth()
  // Who is asking, as rolesToGive reads it.
  const caller = { isAdmin, isSideAdmin, side: mySide }
  // A domain moderator may only ever hand on what it holds, so it is not shown
  // the rest. A courtesy - the server refuses a grant the caller does not
  // hold either way - but a picker offering choices that will be rejected is
  // a worse courtesy than one that does not offer them. One that holds every
  // domain is shown every domain, and may hand on "every domain" itself -
  // the Server admin among them, which the session says holds every server.
  const domains =
    isAdmin || holdsAllDomains
      ? catalogue
      : catalogue.filter((d) => (myDomains || []).includes(d.id))
  const allowAll = isAdmin || holdsAllDomains
  const [users, setUsers] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  // The new-account form. A Super Admin picks the side first and sees
  // nothing else until it has; everyone else is only ever on its own side -
  // a Network admin the network, a Server admin or a domain moderator the
  // servers - so for it the side is simply that. Worked out on every render
  // rather than seeded once, so a session that answers after the dialog
  // opened still gets the right form.
  const [picked, setPicked] = useState(null)
  const side = isAdmin ? picked : mySide === 'network' ? 'network' : 'servers'
  // The roles this caller may give on the side the form is for.
  const offered = side ? rolesToGive(caller, side) : []
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('viewer')
  const [grant, setGrant] = useState(NO_GRANT)

  // One row at a time, like DomainsDialog: a dialog full of simultaneously
  // editable rows invites losing an edit by clicking away.
  const [editing, setEditing] = useState(null)
  const [draft, setDraft] = useState({ username: '', role: 'viewer', side: 'servers', grant: NO_GRANT, password: '' })
  const [confirming, setConfirming] = useState(null)
  const [search, setSearch] = useState('')
  const [ascending, setAscending] = useState(true)
  //: Which account has its details open. One at a time: this is a reference
  //  someone reaches for occasionally, not a column to read down.
  const [opened, setOpened] = useState(null)

  const nameRef = useRef(null)
  const sideRef = useRef(null)
  useEffect(() => {
    // The first question gets the focus: the side for a Super Admin, the
    // name for a domain moderator, which is not asked one.
    ;(sideRef.current || nameRef.current)?.focus()
  }, [])

  // Bumped to refetch. The effect owns the request so it can abort on unmount
  // and ignore an answer that arrived after the dialog closed.
  const [reloadKey, setReloadKey] = useState(0)
  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    let live = true
    fetchUsers(controller.signal)
      .then((list) => {
        if (live) setUsers(list)
      })
      .catch((err) => {
        if (!live || err.name === 'AbortError') return
        setError(err.message)
        setUsers([])
      })
    return () => {
      live = false
      controller.abort()
    }
  }, [reloadKey])

  // Every mutation ends the same way: reload, and surface whatever went wrong
  // in one place rather than per button.
  const run = async (action, message) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
      reload()
      if (message) setNotice(message)
      return true
    } catch (err) {
      setError(err.message)
      return false
    } finally {
      setBusy(false)
    }
  }

  const chooseSide = (next) => {
    setPicked(next)
    // Each side has its own roles - no Domain moderator on the network form, and
    // "Super admin" is one role, both sides - and a grant is not portable
    // either: what was ticked for a servers account is nothing a network
    // account can hold.
    const roles = rolesToGive(caller, next)
    if (!roles.includes(role)) setRole(roles[0] || 'viewer')
    setGrant(NO_GRANT)
  }

  const add = async (e) => {
    e.preventDefault()
    const ok = await run(
      () =>
        createUser({
          username: name.trim(),
          password,
          role,
          // The side is the admin's to leave out: it is on both.
          ...(role === 'admin' ? {} : { side }),
          domains: isScoped(role, side) ? grant.ids : [],
          all_domains: isScoped(role, side) && grant.all,
        }),
      `${name.trim()} added.`
    )
    if (ok) {
      // The side stays chosen: adding a second account of the same kind is
      // the common next step, and the choice is still there to change.
      setName('')
      setPassword('')
      setRole('viewer')
      setGrant(NO_GRANT)
    }
  }

  const save = async (u) => {
    const changes = {
      role: draft.role,
      domains: isScoped(draft.role, draft.side) ? draft.grant.ids : [],
      all_domains: isScoped(draft.role, draft.side) && draft.grant.all,
    }
    // Only a Super Admin moves an account between sides, and an admin has
    // no side to send.
    if (isAdmin && draft.role !== 'admin') changes.side = draft.side
    // Sent only when it actually differs. A PATCH carrying the name it already
    // has would be reported back as a rename and would end every session the
    // account had, for nothing.
    const wanted = (draft.username || '').trim()
    if (wanted && wanted !== u.username) changes.username = wanted
    if (draft.password) changes.password = draft.password
    const before = sideOfRow(u)
    const moved = changes.side && before !== 'all' && changes.side !== before
    const ok = await run(
      () => updateUser(u.username, changes),
      moved
        ? `${u.username} moved to ${draft.side === 'both' ? 'both sides' : `the ${draft.side} side`} and signed out everywhere.`
        : draft.password
          ? `${u.username} saved. Their other sessions were signed out.`
          : `${u.username} saved.`
    )
    if (ok) setEditing(null)
  }

  // The roles an existing account's editor offers: what this caller may give
  // on the draft's side, and - for a Super Admin - Super Admin on either side,
  // since promoting one takes it off its side whichever that was. The role
  // in the draft is always there, so the select never shows a role it is not.
  const editRoles = () => {
    const ids = [...rolesToGive(caller, draft.side)]
    if (isAdmin && !ids.includes('admin')) ids.push('admin')
    if (draft.role && !ids.includes(draft.role)) ids.push(draft.role)
    return ids
  }

  const adminCount = (users || []).filter((u) => u.role === 'admin').length
  const domainName = (id) => domains.find((d) => d.id === id)?.name || id

  // Most privileged first, then the servers side before the network side:
  // the order the paragraph above the form introduces them in, and the order
  // that matters when the question is who can do what. A role the backend
  // grows later still appears - it falls to the end rather than vanishing,
  // which is the safer way for this to be wrong.
  const grouped = useMemo(() => {
    const needle = search.trim().toLowerCase()
    const named = new Map(domains.map((d) => [d.id, d.name]))
    const hit = (u) =>
      !needle ||
      u.username.toLowerCase().includes(needle) ||
      roleLabel(u.role, sideOfRow(u)).toLowerCase().includes(needle) ||
      sideOfRow(u).includes(needle) ||
      (u.domains || []).some((id) => (named.get(id) || id).toLowerCase().includes(needle))

    const keyOf = (u) => (u.role === 'admin' ? 'admin' : `${sideOfRow(u)}:${u.role}`)
    const order = [
      'admin',
      'servers:side_admin',
      'servers:domain_admin',
      'servers:viewer',
      'network:side_admin',
      'network:viewer',
      'both:viewer',
    ]
    const buckets = new Map(order.map((key) => [key, []]))
    for (const u of (users || []).filter(hit)) {
      const key = keyOf(u)
      if (!buckets.has(key)) buckets.set(key, [])
      buckets.get(key).push(u)
    }

    const direction = ascending ? 1 : -1
    for (const list of buckets.values()) {
      // localeCompare with a base sensitivity, so 'alice' and 'Alice' sort
      // together rather than every capital letter arriving first.
      list.sort(
        (a, b) =>
          direction * a.username.localeCompare(b.username, undefined, { sensitivity: 'base' })
      )
    }
    return [...buckets.entries()].filter(([, list]) => list.length > 0)
  }, [users, domains, search, ascending])

  const groupLabel = (key) => {
    if (key === 'admin') return 'Super Admin · both sides'
    const [groupSide, groupRole] = key.split(':')
    return `${SIDES[groupSide]?.label || groupSide} · ${roleLabel(groupRole, groupSide)}`
  }

  const shown = grouped.reduce((n, [, list]) => n + list.length, 0)
  const total = (users || []).length

  // Two panes side by side on a desktop - the new-account form on the left,
  // the accounts on the right, each scrolling on its own - so the dialog is
  // a wide, short window rather than a column that ran off the bottom of the
  // screen with thirty accounts in it. One column again below 860px (App.css
  // .modal--users), where the whole dialog scrolls as it always did.
  //
  // The error and the notice sit above both panes: either pane can cause
  // them (an add on the left, an edit or a delete on the right), and a
  // message under the form about a row in the list would be read as being
  // about the form.
  return (
    <Frame embedded={embedded} title="Users" titleId="users-title" onClose={onClose} className="modal--users">
      <div className="modal-body users-body">
        {error && <div className="panel-error modal-error">{error}</div>}
        {notice && <div className="modal-notice">{notice}</div>}

        <div className="users-layout">
          <section className="users-pane users-pane--new" aria-label="New account">
            {isAdmin && <SideChoice value={side} onChange={chooseSide} disabled={busy} firstRef={sideRef} />}

            {/* What each role on offer is, and only those: a Server admin is
                not told what a Super Admin is, since it cannot make one. */}
            {side === 'all' ? (
              <p className="field-hint">
                A <strong>Super Admin</strong> is on both sides: it sees every server and every network
                device, changes anything, and manages every account - Server and Network admins, and
                other Super Admins. It has no domains to grant.
              </p>
            ) : side === 'network' ? (
              <p className="field-hint">
                A network account sees <strong>every network device</strong> and no servers. Network
                devices are not filed in domains, so there is nothing to grant
                {offered.includes('side_admin') ? (
                  <>
                    : a <strong>Network admin</strong> changes them and manages the network viewers,
                    and a <strong>Viewer</strong> changes nothing but its own password.
                  </>
                ) : (
                  <>
                    . A <strong>Viewer</strong> changes nothing but its own password.
                  </>
                )}
              </p>
            ) : side === 'both' ? (
              <p className="field-hint">
                A <strong>Viewer</strong> of both sides sees the servers in the domains you tick (or{' '}
                <strong>every server</strong>) and every network device, can switch between the two,
                and changes nothing but its own password.
              </p>
            ) : side === 'servers' ? (
              <p className="field-hint">
                {offered.includes('side_admin') && (
                  <>
                    A <strong>Server admin</strong> sees and changes every server — every domain and
                    the machines not filed in one — keeps the domain list, and manages the domain
                    admins and viewers.{' '}
                  </>
                )}
                {offered.includes('domain_admin') && (
                  <>
                    A <strong>Domain moderator</strong> sees and changes the servers in the domains you
                    tick, and manages the viewers inside them.{' '}
                  </>
                )}
                A <strong>Viewer</strong> sees those servers and changes nothing but its own password.
                Every {offered.includes('domain_admin') ? 'domain moderator and viewer' : 'viewer'} is given
                at least one domain, or <strong>every server</strong> — the whole fleet, including
                machines not filed in a domain and domains created later. No servers account ever
                sees a network device.
              </p>
            ) : null}

            {side && (
              <form className="domain-add users-form" onSubmit={add} aria-label={`New ${CHOICES[side].label.toLowerCase()} account`}>
                <label className="field domain-add-name">
                  <span className="field-label">New user</span>
                  <input name="new-username"
                    ref={nameRef}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="firstname.lastname"
                    autoComplete="off"
                    disabled={busy}
                  />
                </label>
                <div className="field domain-add-desc">
                  <PasswordField label="Password" value={password} onChange={setPassword} />
                </div>
                {/* Only where there is a choice: an account type with one role
                    (a Super Admin, a viewer of both sides) says it in its heading. */}
                {offered.length > 1 && (
                  <label className="field users-form-role">
                    <span className="field-label">Role</span>
                    <select name="role" value={role} onChange={(e) => setRole(e.target.value)} disabled={busy}>
                      {offered.map((id) => (
                        <option key={id} value={id}>
                          {roleLabel(id, side)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <button
                  type="submit"
                  className="primary-btn"
                  disabled={busy || !name.trim() || !isAcceptable(password) || needsGrant(role, side, grant)}
                >
                  <PlusIcon />
                  Add
                </button>
              </form>
            )}

            {isScoped(role, side) && (
              <div className="user-grants">
                <span className="field-label" id="new-user-grant-label">
                  {role === 'domain_admin'
                    ? 'Domains this account may see and change'
                    : 'Domains this viewer may see'}
                </span>
                {domains.length === 0 && !allowAll ? (
                  <p className="panel-empty">
                    No domains exist yet, so this account would reach nothing. Create one first.
                  </p>
                ) : (
                  <DomainPicker
                    domains={domains}
                    value={grant}
                    onChange={setGrant}
                    disabled={busy}
                    allowAll={allowAll}
                    label={
                      role === 'domain_admin'
                        ? 'Domains this account may see and change'
                        : 'Domains this viewer may see'
                    }
                  />
                )}
              </div>
            )}
          </section>

          <section className="users-pane users-pane--list" aria-label="Accounts">
            {users !== null && users.length > 0 && (
              <div className="user-toolbar">
                <label className="user-search">
                  <SearchIcon />
                  <input name="user-search"
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search name, role, side or domain"
                    aria-label="Search accounts"
                  />
                </label>
                <button
                  type="button"
                  className="ghost-btn user-sort"
                  onClick={() => setAscending((up) => !up)}
                  title={ascending ? 'Sorted A to Z' : 'Sorted Z to A'}
                  aria-label={ascending ? 'Sort Z to A' : 'Sort A to Z'}
                >
                  Name
                  <ChevronIcon className={ascending ? 'chevron-up' : 'chevron-down'} />
                </button>
                <span className="user-count">
                  {shown === total ? `${total} ${total === 1 ? 'account' : 'accounts'}` : `${shown} of ${total}`}
                </span>
              </div>
            )}

            {users === null ? (
              <p className="panel-empty">Loading users…</p>
            ) : users.length === 0 ? (
              <p className="panel-empty">No accounts.</p>
            ) : shown === 0 ? (
              <p className="panel-empty">No account matches “{search.trim()}”.</p>
            ) : (
              <ul className="domain-list user-list">
                {grouped.map(([key, list]) => (
                  <li key={key} className="user-group">
                    <div className="user-group-head">
                      <span className="user-group-name">{groupLabel(key)}</span>
                      <span className="user-group-count">{list.length}</span>
                    </div>
                    <ul className="user-group-list">
                {list.map((u) => {
                  const isOnlyAdmin = u.role === 'admin' && adminCount === 1
                  const isSelf = u.username === currentUser
                  const rowSide = sideOfRow(u)
                  return (
                    <li key={u.username} className={`domain-row user-row user-row--${rowSide}`}>
                      {/* A button, so the row opens from the keyboard too. The
                          role and side are already the group's heading, so
                          they are not repeated on every row inside it. */}
                      <button
                        type="button"
                        className="user-main"
                        aria-expanded={opened === u.username}
                        onClick={() => setOpened((open) => (open === u.username ? null : u.username))}
                      >
                        <span className="domain-name">
                          <span className="domain-name-text">{u.username}</span>
                          {isSelf && <span className="user-you">you</span>}
                        </span>
                        {rowSide !== 'all' && reachOf(u.role, rowSide) ? (
                          <span className="domain-desc">{reachOf(u.role, rowSide)}</span>
                        ) : isScoped(u.role) ? (
                          <span className="domain-desc">
                            {rowSide === 'both' && 'every network device · '}
                            {u.all_domains
                              ? 'every server'
                              : u.domains.length
                                ? u.domains.map(domainName).join(' · ')
                                : 'no domains granted — reaches nothing'}
                          </span>
                        ) : null}
                        {opened === u.username && (
                          <span className="user-detail">
                            {u.created_at
                              ? `Account created ${formatCreated(u.created_at)}`
                              : 'No creation date recorded for this account.'}
                          </span>
                        )}
                      </button>

                      {editing === u.username ? (
                        <div className="user-edit">
                          <EditSide
                            user={u}
                            draft={draft}
                            setDraft={setDraft}
                            canMove={isAdmin}
                            disabled={busy}
                            domainName={domainName}
                          />
                          {/* Renaming moves the account's primary key and the
                              name its session token carries, so it signs that
                              account out of every browser. The title says so
                              rather than leaving it to be discovered. */}
                          <input name="username"
                            type="text"
                            className="user-rename"
                            value={draft.username}
                            onChange={(e) => setDraft((d) => ({ ...d, username: e.target.value }))}
                            placeholder={u.username}
                            aria-label={`Username for ${u.username}`}
                            title="Changing this signs the account out of every browser"
                            disabled={busy}
                          />
                          <select name="role"
                            value={draft.role}
                            onChange={(e) => setDraft((d) => ({ ...d, role: e.target.value }))}
                            disabled={busy || isOnlyAdmin || editRoles().length < 2}
                            aria-label={`Role for ${u.username}`}
                            title={
                              isOnlyAdmin
                                ? 'This is the only admin. Promote another account first.'
                                : undefined
                            }
                          >
                            {editRoles().map((id) => (
                              <option key={id} value={id}>
                                {roleLabel(id, draft.side)}
                              </option>
                            ))}
                          </select>
                          {isScoped(draft.role, draft.side) && (
                            <DomainPicker
                              domains={domains}
                              value={draft.grant}
                              onChange={(grant) => setDraft((s) => ({ ...s, grant }))}
                              disabled={busy}
                              allowAll={allowAll}
                              label={`Domains for ${u.username}`}
                            />
                          )}
                          {/* The class carries the styling, NOT the type. Generate
                              reveals what it made, which flips this to
                              type="text" - and every rule keyed on
                              input[type='password'] stopped matching at that
                              moment, so the field lost its width, height,
                              padding and ground and fell back to a raw browser
                              widget too narrow to show the 20 characters it had
                              just been given. */}
                          <input name="new-password"
                            type={draft.reveal ? 'text' : 'password'}
                            className="user-password"
                            value={draft.password}
                            onChange={(e) => setDraft((d) => ({ ...d, password: e.target.value }))}
                            placeholder="new password (optional)"
                            aria-label={`New password for ${u.username}`}
                            autoComplete="new-password"
                            disabled={busy}
                          />
                          {/* A button, not the full checklist: this row sits in a
                              list, and tripling the height of every row to explain
                              a field that is usually left blank is not a trade
                              worth making. The rule is still enforced - Save stays
                              disabled below, and the server refuses regardless. */}
                          <button
                            type="button"
                            className="ghost-btn"
                            onClick={() =>
                              setDraft((d) => ({ ...d, password: generate(), reveal: true }))
                            }
                            disabled={busy}
                            title="Generate a password that meets the policy"
                          >
                            Generate
                          </button>
                          <span className="user-edit-actions">
                            <button
                              type="button"
                              className="primary-btn"
                              onClick={() => save(u)}
                              disabled={
                                busy ||
                                (draft.password !== '' && !isAcceptable(draft.password)) ||
                                // Same rule as Add: a servers account keeps at
                                // least one domain, or every domain.
                                needsGrant(draft.role, draft.side, draft.grant)
                              }
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              className="ghost-btn"
                              onClick={() => setEditing(null)}
                              disabled={busy}
                            >
                              Cancel
                            </button>
                          </span>
                        </div>
                      ) : confirming === u.username ? (
                        <span className="domain-confirm">
                          <span className="domain-confirm-text">Delete {u.username}?</span>
                          <button
                            type="button"
                            className="ghost-btn danger-btn"
                            disabled={busy}
                            onClick={async () => {
                              const ok = await run(
                                () => deleteUser(u.username),
                                `${u.username} deleted.`
                              )
                              if (ok) setConfirming(null)
                            }}
                          >
                            Delete
                          </button>
                          <button
                            type="button"
                            className="ghost-btn"
                            onClick={() => setConfirming(null)}
                            disabled={busy}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <span className="user-actions">
                          {/* Below a Super Admin, an account is not its own
                              to edit here - the API manages only the ones
                              below it (accounts._may_manage) and answers 404
                              for itself. Its password is the user menu's. */}
                          <button
                            type="button"
                            className="ghost-btn"
                            disabled={busy || (isSelf && !isAdmin)}
                            title={isSelf && !isAdmin ? 'Change your own password from your menu' : undefined}
                            onClick={() => {
                              setEditing(u.username)
                              setDraft({
                                username: u.username,
                                role: u.role,
                                // An admin has no side to move; demoted in
                                // this editor, it starts on the servers side.
                                side: rowSide === 'network' || rowSide === 'both' ? rowSide : 'servers',
                                grant: { all: Boolean(u.all_domains), ids: [...(u.domains || [])] },
                                password: '',
                              })
                            }}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="icon-btn danger"
                            aria-label={`Delete ${u.username}`}
                            disabled={busy || isSelf || isOnlyAdmin}
                            title={
                              isSelf
                                ? 'You cannot delete the account you are signed in as'
                                : isOnlyAdmin
                                  ? 'This is the only admin. Promote another account first.'
                                  : `Delete ${u.username}`
                            }
                            onClick={() => setConfirming(u.username)}
                          >
                            <TrashIcon />
                          </button>
                        </span>
                      )}
                    </li>
                  )
                })}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        {!embedded && (
          <div className="modal-actions">
            <button type="button" className="ghost-btn" onClick={onClose}>
              Done
            </button>
          </div>
        )}
      </div>
    </Frame>
  )
}
