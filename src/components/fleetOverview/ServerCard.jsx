// One machine's card in the fleet grid, and its row in the list and table views.

import { DIALECTS, platformInfo } from '../../metrics'
import { useRefresh } from '../../hooks/usePrometheus'
import { STATUS_TEXT, isParked, lastKnown, stateLabel, statusText } from '../../lib/fleet'
import { formatDateTime, formatDuration, formatRelative } from '../../lib/format'
import { hostOf, portOf } from '../../lib/prometheus'
import { roleLabel } from '../../lib/thresholds'
import { databaseLabel } from '../../lib/databaseMetrics'
import {
  ChevronIcon,
  CloudIcon,
  HistoryIcon,
  LinuxIcon,
  RouterIcon,
  ServerIcon,
  VmIcon,
  VmLinuxIcon,
  VmWindowsIcon,
  WindowsIcon,
  WslIcon,
} from '../Icons'
import { CardFigures, TempBars } from './figures'
import LastKnownMeters from './LastKnownMeters'
import StateChip from '../StateChip'

const OS_ICON = { linux: LinuxIcon, windows: WindowsIcon, network: RouterIcon }
// A platform outranks the OS. WSL is Linux to every query, but on the wall it
// is its own kind of machine - which is already how the groups read it. A
// virtual machine likewise: the framed box for a hypervisor someone runs, the
// cloud for a provider's instance (metrics.js platformInfo picks which), and
// the OS moves into the words on the card's foot.
const PLATFORM_ICON = { wsl: WslIcon, vm: VmIcon, 'vm-linux': VmLinuxIcon, 'vm-windows': VmWindowsIcon, cloud: CloudIcon }
const MARKS = { ...OS_ICON, ...PLATFORM_ICON }

/** "in 6 days", "in 3 hours", "any moment now" - how long a trashed server has left. */
function timeLeft(expiresAt, now) {
  if (!expiresAt) return null
  const s = (new Date(expiresAt).getTime() - now) / 1000
  return s <= 0 ? 'any moment now' : `in ${formatDuration(s)}`
}

// The table's "Last known" column: lib/fleet.js lastKnown says what it holds.
// Rendered in every view and shown only in the table, like the column
// headings (TableHead.jsx); the table then hides the card's own "Last known ·"
// line, so the fact is said once a row.
// The " ago" is its own span so a phone-width table can drop it from sight
// (fleet.css) and keep "3h 5m" whole in a narrow column - the column heading
// and the tooltip already say it is a time in the past.
function LastKnownCell({ server, now }) {
  const { text, title } = lastKnown(server, now)
  const ago = text.endsWith(' ago')
  return (
    <span className={`server-card-seen seen-${server.status}`} title={title} aria-hidden="true">
      <span className="visually-hidden">Last known: </span>
      {ago ? text.slice(0, -4) : text}
      {ago && <span className="seen-ago"> ago</span>}
    </span>
  )
}

export default function ServerCard({ server, onOpen }) {
  const platform = platformInfo(server)
  // Drives the icon and its tint. Only a kind we actually draw gets a class,
  // so an unrecognised OS falls through to the neutral grey rather than to
  // nothing.
  const iconKind = platform ? platform.icon : OS_ICON[server.os] ? server.os : null
  const Icon = MARKS[iconKind] || ServerIcon
  // The mark is new, so name it on hover rather than leaving people to guess.
  // A VM's names its hypervisor or cloud: "Virtual machine · VMware".
  // And what it is for, when that is not the default: the role decides its
  // lines, and the tooltip is the one place on the card that costs nothing.
  const kind = platform?.long || DIALECTS[server.os]?.label || null
  const iconLabel =
    kind && server.role && server.role !== 'general' ? `${kind} · ${roleLabel(server.role)} server` : kind
  const { at } = useRefresh()

  const down = server.status === 'down'
  // An unreachable host with a known last-seen moment has a history worth
  // showing; one without has been gone longer than the lookback, or was never
  // scraped at all, and has only the error to show.
  const remembered = down && server.lastSeen != null
  // Down a moment ago, and the question of when it was last seen still out.
  const asking = down && !remembered && server.lastSeenPending
  // A parked machine - inactive, pending, archived, trashed - is not an alarm
  // whatever its scrape says.
  const parked = isParked(server)
  const status = parked ? stateLabel(server) : statusText(server)
  // Inside a maintenance window: its alerts are silenced on purpose, so the
  // card is as quiet as a parked one, and says why. The body still shows its
  // readings - it is being worked on, not switched off.
  const maintenance = !parked && server.in_maintenance ? server.in_maintenance : null

  return (
    // An inactive machine gets the neutral card whatever its scrape status:
    // the red tint and the border are the visual half of "this is a problem",
    // and it is not one. The scrape error is still shown, just not as an alarm.
    <button
      type="button"
      className={`server-card card-${parked || maintenance ? 'inactive' : server.status}`}
      onClick={() => onOpen(server.id)}
      // The card is one button around a whole block, so its accessible name
      // would be everything on it - name, address, three rings, every
      // temperature, the uptime and "View details" - read out as one run-on
      // sentence for every machine in the fleet. The name and the status are
      // what somebody moving through the grid needs to pick one; the detail
      // page has the rest. So everything else on the card is aria-hidden
      // below - the mark, the address, the readings, the last-known cell, the
      // foot - and the name comes from what is left: "anish Unreachable".
      //
      // From the content, not from an aria-label. It used to be a label
      // ("anish, Unreachable"), which said the same thing to a screen reader
      // but did not match the card's visible text - and speech-input users
      // pick a control by saying what they can see on it, which only works
      // when its name is made of those words. axe flagged every card
      // (label-content-name-mismatch). Built from the card's own name and
      // status, it is visible text by construction.
      //
      // A platform is the one addition, in words nobody sees (next to the
      // status): the mark that says "virtual machine" or "WSL" is a picture,
      // so what it means is said once, there.
      // The scrape error is a detail, not a headline: it is on the card as a
      // tooltip - hover anywhere on an unreachable card to read it - rather
      // than taking a line of the card's fixed height.
      title={down ? server.lastError || 'No response from exporter' : undefined}
    >
      <div className="server-card-head">
        <span
          className={`server-card-icon${iconKind ? ` os-${iconKind}` : ''}`}
          title={iconLabel || undefined}
          // Its title is a tooltip for the pointer, and would otherwise be
          // the first word of the card's name ("Windows anish Unreachable").
          aria-hidden="true"
        >
          <Icon />
        </span>
        <div className="server-card-id">
          <div className="server-card-name">{server.name}</div>
          {/* Omitted entirely rather than left empty: a signed-out browser has
            no address to show, and a blank line under the name reads as a
            rendering fault rather than as a redaction.

            Host and port in separate spans, though they read as one string:
            in the table view this line is a cell that can get narrow, and
            ellipsising the whole thing produced "172.23.4.109:91…" - a port
            cut in half, which is worse than no port at all. Split, the view
            can drop the port and keep the address whole. Non-admins are sent
            no port to begin with (useFleet masks it), so the second span is
            simply absent for them. */}
          {server.instance ? (
            <div className="server-card-addr" aria-hidden="true">
              <span className="addr-host">{hostOf(server.instance)}</span>
              {portOf(server.instance) ? (
                <span className="addr-port">:{portOf(server.instance)}</span>
              ) : null}
            </div>
          ) : null}
        </div>
        {parked ? (
          <StateChip server={server} />
        ) : maintenance ? (
          <span
            className="server-status status-parked status-maintenance"
            title={`In maintenance until ${formatDateTime(maintenance.until)}${maintenance.reason ? `: ${maintenance.reason}` : ''} · scrape status: ${STATUS_TEXT[server.status]}`}
          >
            <span className="status-dot dot-parked" />
            In maintenance
          </span>
        ) : (
          <span className={`server-status status-${server.status}`}>
            <span className={`status-dot dot-${server.status}`} />
            {status}
          </span>
        )}
        {platform ? <span className="visually-hidden">, {platform.long}</span> : null}
      </div>

      {/* Fixed-height cards: whatever a host reports - three rings and up
          to five temperature bars - scrolls inside this box rather than
          growing the card, so a row of cards stays a row. */}
      <div className="server-card-body" aria-hidden="true">
        {server.state === 'trashed' ? (
          <div className="server-card-note">
            In the trash · deleted permanently {timeLeft(server.expires_at, at)}. Not scraped
            meanwhile; open it to restore.
          </div>
        ) : server.state === 'archived' ? (
          <div className="server-card-note">
            Archived · not scraped. Its record and history are kept; open it to restore.
          </div>
        ) : down ? (
          remembered ? (
            <>
              {/* Two spans rather than one sentence: the table view has about
                  85px for this and drops the label, keeping the age. The title
                  carries the whole phrase wherever it is shortened. */}
              <div
                className="server-card-asof"
                title={`Last known reading · ${formatRelative(at / 1000 - server.lastSeen)}`}
              >
                <HistoryIcon />
                <span className="asof-label">Last known ·</span>
                <span className="asof-age">{formatRelative(at / 1000 - server.lastSeen)}</span>
              </div>
              <LastKnownMeters server={server} />
            </>
          ) : asking ? (
            // Neutral until the answer is in: most hosts that have just gone
            // down were there a minute ago, and saying otherwise for the
            // second the query takes is the wrong way round.
            <div className="server-card-note server-card-note--quiet">
              Looking up this host&rsquo;s last reading…
            </div>
          ) : (
            <div className="server-card-note server-card-note--quiet">
              No readings from this host in the last 7 days.
            </div>
          )
        ) : server.status === 'unknown' && server.promSilent ? (
          // Not the machine's fault, and not a first scrape either: nothing
          // at all has come back from Prometheus since the page loaded.
          <div className="server-card-note">
            Prometheus isn&rsquo;t answering, so there are no readings yet. This page keeps
            asking and fills in as soon as it does.
          </div>
        ) : server.status === 'unknown' ? (
          <div className="server-card-note">
            Waiting for Prometheus to scrape this target for the first time.
          </div>
        ) : (
          <>
            <CardFigures server={server} />
            <TempBars temps={server.temps} />
          </>
        )}
      </div>

      <LastKnownCell server={server} now={at} />

      <div className="server-card-foot" aria-hidden="true">
        {/* Two spans, not one sentence. The table view stacks these - what the
            machine runs on the upper line, how long it has been up on the
            lower one - and it cannot split a single text node. The separator
            between them is drawn by CSS (.server-card-uptime::before) so the
            other views still read "Windows · on mihir · up 2d 8h" as one
            phrase, and the table view simply turns it off. */}
        <span className="server-card-plat">
          {/* WSL stands in for the OS word - it is Linux by definition. A VM
              keeps its OS, since "a VMware guest" says nothing about which
              one, and adds what it runs on. */}
          {!platform ? server.os : platform.key === 'wsl' ? platform.label : `${server.os} · ${platform.label}`}
          {server.host && (
            <>
              {' · on '}
              <span className="server-card-host">{server.host.name}</span>
            </>
          )}
          {/* The machine runs a database UniDash watches from inside. Inside
              this line rather than a new one, so a card with it is the same
              size as one without; the detail page has the databases. */}
          {server.databases?.length > 0 && (
            <span className="server-card-db" title={server.databases.map(databaseLabel).join(', ')}>
              DB
            </span>
          )}
        </span>
        {!remembered && server.uptime != null && Number.isFinite(server.uptime) ? (
          <span className="server-card-uptime">up {formatDuration(server.uptime)}</span>
        ) : null}
        {/* Not a nested button - the whole card is one - but styled as the
            way in. Every card says it opens: a down host offers what it
            looked like before it went, any other its full detail page. */}
        <span className="server-card-cta">
          {remembered ? 'View last known data' : 'View details'}
          <ChevronIcon />
        </span>
      </div>
    </button>
  )
}
