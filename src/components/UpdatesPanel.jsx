import { DIALECTS, dialectFor, fleetQuery, roleQueries } from '../metrics'
import { useQueryMany, useRefresh } from '../hooks/usePrometheus'
import Skeleton from './Skeleton'
import { groupByServer, isParked, parkedLast, valueByServer } from '../lib/fleet'
import { formatDate, formatRelative } from '../lib/format'
import FindingItems from './FindingItems'
import HostRow from './HostRow'
import { RefreshIcon } from './Icons'
import BoardPanel from './BoardPanel'

// Microsoft's MsrcSeverity, which windows_exporter passes through untouched.
// It is only set for security updates, so most rows carry an empty string —
// those are shown by category ("Updates", "Drivers") or not at all rather than
// as a fake severity.
//
// This is a different vocabulary from the `severity` label on our alerts
// (ALERT_SEVERITY_RANK in lib/alertmanager.js): Microsoft's four steps are
// critical / important / moderate / low, ours are critical / warning / info.
// Only "critical" is spelt the same, and even that means "exploitable
// without user action" here rather than "page someone". Kept separate and
// named for its source so the two are never merged by accident.
const MSRC_SEVERITY_CLASS = {
  critical: 'crit',
  important: 'warn',
  moderate: 'info',
  low: 'info',
}

const MSRC_SEVERITY_RANK = { critical: 3, important: 2, moderate: 1, low: 0 }

// Microsoft's update categories are named in the plural - "Security Updates",
// "Critical Updates", "Drivers" - because they name a whole class of update in
// the catalogue. This chip does not label a class; it labels the one update on
// the row beside it. So "SECURITY UPDATES" on a row holding a single KB is
// simply the wrong number, and the catalogue's name is mapped to what the row
// actually holds. Anything not in this table is left exactly as the exporter
// sent it, rather than being de-pluralised by stripping an 's' from a word this
// does not recognise.
const CATEGORY_SINGULAR = {
  'security updates': 'Security update',
  'critical updates': 'Critical update',
  'definition updates': 'Definition update',
  'update rollups': 'Update rollup',
  'feature packs': 'Feature pack',
  'service packs': 'Service pack',
  updates: 'Update',
  drivers: 'Driver',
  tools: 'Tool',
  upgrades: 'Upgrade',
}

const categoryKey = (category) => String(category || '').trim().toLowerCase()
const categoryLabel = (category) => CATEGORY_SINGULAR[categoryKey(category)] || category

/** English that matches the count, for the handful of places that need it. */
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

/** How many updates to name per host before collapsing the rest into a count. */
const NAMES_SHOWN = 5

/**
 * The name of one pending update.
 *
 * `title` is the full Windows Update display name ("2026-01 Cumulative Update
 * for Windows 11 Version 24H2 for x64-based Systems (KB5034123)"), which is the
 * thing an operator recognises. `id` is the update's GUID and only appears as a
 * fallback, because a GUID at least identifies the row.
 */
function updateName(metric) {
  return metric.title || metric.package || metric.id || 'Unnamed update'
}

function severityOf(metric) {
  return (metric.severity || '').toLowerCase()
}

/** Worst severity first, so a critical fix is named even among thirty items. */
function bySeverity(a, b) {
  const bySev = (MSRC_SEVERITY_RANK[severityOf(b)] ?? -1) - (MSRC_SEVERITY_RANK[severityOf(a)] ?? -1)
  // apt carries no severity, so every row ties and the list would otherwise
  // come out in whatever order Prometheus returned - reshuffling on refresh.
  return bySev || updateName(a).localeCompare(updateName(b))
}

function UpdateItem({ metric }) {
  const severity = severityOf(metric)
  const tone = MSRC_SEVERITY_CLASS[severity]
  const category = metric.category || ''
  // apt names the version a package is moving to, which is the useful half of
  // "libssh-4 is out of date" - and the full before/after goes in the tooltip.
  const version = metric.new_version || ''
  const versionTitle = metric.current_version
    ? `${metric.current_version} → ${metric.new_version}`
    : version

  // What KIND of update this is: Microsoft's severity when it rated one, the
  // catalogue category otherwise. It classifies the row rather than adding a
  // fact to the end of it, so it reads BEFORE the name - trailing the title it
  // landed in a different place on every row, because the titles are different
  // lengths. Squared off rather than a pill, so it reads as a label on the row
  // and not as a status badge like the ones on the row's right.
  const kind = tone ? (
    <span className={`finding-tag finding-tag--box finding-tag--${tone}`}>{severity}</span>
  ) : category ? (
    <span className="finding-tag finding-tag--box">{categoryLabel(category)}</span>
  ) : null

  return (
    <>
      {kind}
      <span className="finding-title" title={updateName(metric)}>
        {updateName(metric)}
      </span>
      {version ? (
        <span className="finding-tag update-version" title={versionTitle}>
          {version}
        </span>
      ) : null}
    </>
  )
}

/**
 * Why a host is reporting no updates at all, in one place.
 *
 * Every branch says only what the metrics show. The panel knows whether the
 * collector is on and whether it errored; it does not know *why* it errored,
 * because windows_exporter publishes a success flag and no error text. So the
 * failing branch names the signal and points at the exporter's log rather than
 * naming a cause - an explanation the panel cannot verify reads as fact to
 * whoever is looking at it, and sends them to fix the wrong thing.
 *
 * `status` is the collector's success flag: 0 on and erroring, 1 on and fine,
 * null no flag at all. It only ever arrives for Windows - Linux has no honest
 * equivalent (see updatesCollectorStatus in metrics.js), so it is always null
 * there and that branch is not reached.
 */
function NoUpdateData({ os, status }) {
  if (os === 'windows') {
    if (status === 0) {
      return (
        <>
          The agent reports its Windows Update check failing on this host
          (<code>windows_exporter_collector_success</code> is 0), and a check that fails publishes
          nothing — so there is no update data, and none of it means the host is up to date. The
          agent reports that it failed, not why: the error is in its log on that host
          (<code>C:\ProgramData\UniDash\agent.log</code>).
        </>
      )
    }
    if (status === 1) {
      return (
        <>
          The agent's last Windows Update check succeeded, but it has published no update data
          yet. It asks Windows Update every three hours rather than on every scrape, so a
          recently restarted agent reports success before it has an answer.
        </>
      )
    }
    return (
      <>
        No update data from this host, and no check status either — so the host is not being
        scraped at all, or its agent is too old to check.
      </>
    )
  }
  return (
    <>
      No update data from this host. The agent asks apt or dnf once an hour; an agent too old
      to, or a distribution with neither, publishes nothing here.
    </>
  )
}

/** The named list, shared by the fleet panel (capped) and the detail page. */
const UpdateItems = ({ items, limit }) => (
  <FindingItems
    items={items}
    limit={limit}
    keyOf={(m) => `${m.id || ''}${updateName(m)}`}
    render={(m) => <UpdateItem metric={m} />}
    moreLabel="more waiting to install"
  />
)

/**
 * One host's row.
 *
 * The two exporters answer the same question in different shapes, and the row
 * shows whichever it was given:
 *
 *   Windows  one info series per update, so the updates can be named.
 *   Linux    apt/yum report counts through the textfile collector, so the row
 *            can say how many and how many are security fixes, but not which.
 *
 * Pretending the second is the first would mean inventing package names, and
 * pretending the first is the second would mean throwing away the names we do
 * have — so the row carries both cases explicitly.
 */
function HostUpdates({ server, items, count, security, reboot, checkedAt, installedAt, kb = null, now, collectorStatus }) {
  const named = items.length
  const pending = named || count || 0
  const age = checkedAt ? (now - checkedAt * 1000) / 1000 : null
  // Nothing at all from this host: no count, no timestamp, nothing named.
  const silent = checkedAt == null && count == null && named === 0
  // Every verdict this row can reach, as a chip under the name rather than a
  // badge in a fixed column on the right. A host with work waiting says so as
  // a count ("9 updates"), and a host with none says so in a word ("not
  // reporting"); those are the same statement and belong in the same place,
  // so the eye does not travel to a different side of the row per host.
  // `silent` already implies nothing is pending, so the cases are disjoint.
  const verdict = !silent
    ? pending === 0
      ? { text: 'up to date', tone: 'ok' }
      : null
    : { text: collectorStatus === 0 ? 'collector failing' : 'not reporting', tone: null }

  return (
    <HostRow
      tone={silent ? 'unknown' : pending || reboot ? 'pending' : 'clean'}
      name={server.name}
      address={server.instance}
      server={server}
      // The verdict is a chip below; with no chip here the right-hand column
      // collapses, so the "checked" note ends at the row's edge.
      chip={null}
      // Pending updates with no timestamp would read as "3 pending / never
      // checked", which contradicts itself. The count is the information.
      aside={[
        age != null ? `checked ${formatRelative(age)}` : pending === 0 ? 'never checked' : '',
        installedAt != null && `patched ${formatDate(installedAt * 1000)}${kb ? ` (${kb})` : ''}`,
      ].filter(Boolean).join(' · ')}
    >
      {/* What this host has to say, left to right, loudest last: how many are
          waiting, how many of those are security fixes, whether it needs a
          reboot. Two chips rather than one reading "9 security updates",
          because on a host where every pending update is a security fix that
          phrasing is indistinguishable from one where only nine of three
          hundred are: the pair states both numbers and lets the amber one
          stand out. A host with nothing waiting carries its verdict here
          instead, in the same place, so the eye does not move per row. */}
      {(verdict || pending > 0 || security > 0 || reboot) && (
        <div className="finding-flags">
          {verdict && (
            <span className={verdict.tone ? `finding-tag finding-tag--${verdict.tone}` : 'finding-tag'}>
              {verdict.text}
            </span>
          )}
          {pending > 0 && (
            <span className="finding-tag">{plural(pending, 'update', 'updates')}</span>
          )}
          {security > 0 && <span className="finding-tag finding-tag--warn">{security} security</span>}
          {reboot && <span className="finding-tag finding-tag--crit">reboot required</span>}
        </div>
      )}

      {/* The detail under the chips folds away until the row is hovered
          (fleet.css .update-more): the chips are the scan, this the read. */}
      <div className="update-more">
        <div>
          {named > 0 ? (
            <UpdateItems items={items} limit={NAMES_SHOWN} />
          ) : pending > 0 ? (
            <div className="finding-note">
              {/* Said once, where the absence is visible, so nobody reads the
                  missing list as a bug. Short, because it sits under every Linux
                  row: apt itself prints the exact follow-up command once it has
                  refreshed, so pointing at `sudo apt update` gets the reader
                  further than naming a second command they have to copy.

                  The count leads the sentence rather than sitting only in a chip.
                  The chips are scanned; this line is the one someone reads when
                  they have decided to act, and "run this" means more with the
                  number it applies to in front of it. */}
              <strong>{plural(pending, 'update', 'updates')} pending</strong> — run{' '}
              <code>sudo apt update</code> on the host machine.
            </div>
          ) : silent ? (
            <div className="finding-note">
              <NoUpdateData os={server.os} status={collectorStatus} />
            </div>
          ) : null}
        </div>
      </div>
    </HostRow>
  )
}

/**
 * Pending updates across the fleet.
 *
 * Windows Update comes from windows_exporter's `update` collector; apt and yum
 * come from node_exporter's textfile collector. Both are asked for through the
 * dialects, so one query covers a mixed fleet and the panel never has to know
 * which exporter a host runs.
 */
export default function UpdatesPanel({ fleet, shown = null }) {
  const { at: now } = useRefresh()
  // Hosts whose dialect can answer at all — SNMP devices cannot. The queries
  // cover the whole fleet either way, so narrowing the grid does not
  // re-fetch; only which rows are drawn changes.
  const hosts = (shown || fleet).filter((server) => dialectFor(server.os).updateCount)
  const any = hosts.length > 0

  // Named items are Windows-only; the counts, freshness and flags cover both.
  // One batch, not five fetches: they answer one question and settle together.
  const batch = useQueryMany(
    any
      ? {
          named: DIALECTS.windows.updates(),
          counts: fleetQuery('updateCount'),
          security: fleetQuery('updatesSecurity'),
          reboots: fleetQuery('rebootRequired'),
          checked: fleetQuery('updatesCheckedAt'),
          installed: fleetQuery('updatesInstalledAt'),
          last: fleetQuery('updatesLastInstalled'),
          status: fleetQuery('updatesCollectorStatus'),
        }
      : {}
  )
  const named = batch.rows('named')
  const counts = batch.rows('counts')
  const security = batch.rows('security')
  const reboots = batch.rows('reboots')
  const checked = batch.rows('checked')
  const installed = batch.rows('installed')
  const last = batch.rows('last')
  const status = batch.rows('status')

  const itemsBy = groupByServer(named.data)
  const kbBy = groupByServer(last.data)
  const countBy = valueByServer(counts.data)
  const securityBy = valueByServer(security.data)
  const rebootBy = valueByServer(reboots.data)
  const checkedBy = valueByServer(checked.data)
  const installedBy = valueByServer(installed.data)
  // The value is the signal here, and its absence is a third state: 0 is a
  // collector that is on and erroring, 1 is on and fine, and no series at all
  // is a host that never answered for it. `.get` returning undefined for the
  // last of those is why the row is handed `?? null` rather than the raw get.
  const statusBy = valueByServer(status.data)

  // The header counts active hosts only. An inactive one is still listed -
  // last, marked - but updates waiting on a machine switched off are not
  // work to schedule, so they are not in "N pending" or in its host count.
  const counted = hosts.filter((s) => !isParked(s))
  const total = counted.reduce(
    (sum, s) => sum + (itemsBy.get(s.id)?.length || countBy.get(s.id) || 0),
    0
  )
  const error = named.error || counts.error || checked.error
  const loading = named.loading || counts.loading || checked.loading

  // Only hosts with something to say: updates waiting, a reboot due, or no
  // update data at all. An up-to-date host is the normal case and a row per
  // machine saying so is what makes the panel stop being read. Hosts with
  // something waiting first, then alphabetically: the panel exists to answer
  // "what needs patching", so that goes at the top.
  const pending = (s) => itemsBy.get(s.id)?.length || countBy.get(s.id) || 0
  const silent = (s) => checkedBy.get(s.id) == null && !countBy.has(s.id) && !itemsBy.has(s.id)
  // In the grid's order when the grid has one; most pending first otherwise.
  // Either way an inactive machine's row goes under every active one's.
  const found = hosts.filter((s) => pending(s) > 0 || rebootBy.get(s.id) === 1 || silent(s))
  if (!shown) found.sort((a, b) => pending(b) - pending(a) || a.name.localeCompare(b.name))
  const rows = parkedLast(found)
  const clean = counted.length - rows.filter((s) => !isParked(s)).length

  return (
    // Spans the overview row: a cumulative update's name runs well past 100
    // characters, and naming what is pending is the point of the panel.
    <BoardPanel className="panel panel--wide">
      <div className="panel-head">
        <div className="panel-title panel-title--updates">
          <RefreshIcon />
          <span>Updates</span>
        </div>
        {any && !error ? (
          <div className="panel-stats">
            <span className={`panel-summary ${total ? 'pending' : 'clean'}`}>
              {total ? `${total} pending` : 'all up to date'}
            </span>
            <span className="panel-sub">
              {clean > 0 ? `${clean} of ${counted.length} up to date` : `${counted.length} ${counted.length === 1 ? 'host' : 'hosts'}`}
            </span>
          </div>
        ) : (
          <span className="panel-sub">Windows Update · apt/yum</span>
        )}
      </div>

      <div className="host-list">
        {!any ? (
          <div className="panel-empty">No hosts in the fleet report updates</div>
        ) : error ? (
          <div className="panel-empty panel-error">{error}</div>
        ) : loading && !checked.data.length && !counts.data.length && !named.data.length ? (
          <div className="panel-empty">Checking update state…</div>
        ) : rows.length === 0 ? (
          <div className="panel-empty">
            {hosts.length === 1
              ? 'The only host reporting updates is up to date.'
              : `All ${hosts.length} hosts are up to date.`}
          </div>
        ) : (
          rows.map((server) => (
            <HostUpdates
              key={server.id}
              server={server}
              items={(itemsBy.get(server.id) || []).slice().sort(bySeverity)}
              count={countBy.has(server.id) ? countBy.get(server.id) : null}
              security={securityBy.get(server.id) || 0}
              reboot={rebootBy.get(server.id) === 1}
              checkedAt={checkedBy.get(server.id) ?? null}
              installedAt={installedBy.get(server.id) ?? null}
              kb={kbBy.get(server.id)?.[0]?.kb || null}
              collectorStatus={statusBy.get(server.id) ?? null}
              now={now}
            />
          ))
        )}
      </div>
    </BoardPanel>
  )
}

/**
 * The same question for one machine, for its detail page. Rendered only for
 * hosts whose dialect can answer, so it never appears on an SNMP device.
 */
export function ServerUpdates({ server }) {
  const { at: now } = useRefresh()
  const q = roleQueries(server)

  const batch = useQueryMany({
    named: q('updates'),
    counts: q('updateCount'),
    security: q('updatesSecurity'),
    reboot: q('rebootRequired'),
    checked: q('updatesCheckedAt'),
    installed: q('updatesInstalledAt'),
    last: q('updatesLastInstalled'),
    status: q('updatesCollectorStatus'),
  })
  const named = batch.rows('named')
  const counts = batch.rows('counts')
  const security = batch.rows('security')
  const reboot = batch.rows('reboot')
  const checked = batch.rows('checked')
  const installed = batch.rows('installed')
  const last = batch.rows('last')
  const status = batch.rows('status')

  const items = named.data.map((row) => row.metric).sort(bySeverity)
  // The newest installed update, by KB number (Windows only); its title is the tooltip.
  const lastInstalled = last.data[0]?.metric || null
  const count = counts.data.length ? counts.data[0].value : null
  const securityCount = security.data.length ? security.data[0].value : 0
  const needsReboot = reboot.data.length ? reboot.data[0].value === 1 : false
  const checkedAt = checked.data.length ? checked.data[0].value : null
  const installedAt = installed.data.length ? installed.data[0].value : null
  const error = named.error || counts.error || checked.error
  const pending = items.length || count || 0
  // Same rule as Services: no "never checked" or "no update data" verdict
  // while the first answer is still on its way.
  const checking = batch.loading && !named.data.length && !counts.data.length && !checked.data.length

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-title panel-title--updates">
          <RefreshIcon />
          <span>Updates</span>
        </div>
        <span className="panel-sub">
          {checkedAt != null
            ? `checked ${formatRelative((now - checkedAt * 1000) / 1000)}`
            : checking
              ? 'checking…'
              : pending === 0 && 'never checked'}
          {installedAt != null && ` · patched ${formatDate(installedAt * 1000)}`}
          {installedAt != null && lastInstalled?.kb && (
            <>
              {' '}
              <span title={lastInstalled.title}>({lastInstalled.kb})</span>
            </>
          )}
        </span>
      </div>

      {/* The same pair the fleet panel draws, for the same reason: "55
          security" on its own does not say whether that is 55 of 55 or 55 of
          312, and the list below is long enough that nobody counts it. The
          total is neutral so the amber figure stays the one that carries. */}
      {(pending > 0 || securityCount > 0 || needsReboot) && (
        <div className="finding-flags finding-flags--detail">
          {pending > 0 && <span className="finding-tag">{plural(pending, 'update', 'updates')}</span>}
          {securityCount > 0 && (
            <span className="finding-tag finding-tag--warn">{securityCount} security</span>
          )}
          {needsReboot && <span className="finding-tag finding-tag--crit">reboot required</span>}
        </div>
      )}

      <div className="finding-scroll">
        {error ? (
          <div className="panel-empty panel-error">{error}</div>
        ) : checking ? (
          <Skeleton rows={5} />
        ) : items.length > 0 ? (
          <div className="finding-items--detail reveal">
            <UpdateItems items={items} />
          </div>
        ) : pending > 0 ? (
          <div className="panel-empty reveal">
            <strong>{plural(pending, 'update', 'updates')} pending</strong> — run{' '}
            <code>sudo apt update</code> on the host machine to list them.
          </div>
        ) : (
          <div className="panel-empty reveal">
            {checkedAt == null && count == null ? (
              <NoUpdateData os={server.os} status={status.data.length ? status.data[0].value : null} />
            ) : (
              'No updates pending'
            )}
          </div>
        )}
      </div>
    </section>
  )
}
