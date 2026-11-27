import { lazy, Suspense, useState } from 'react'
import { DETAIL_PANELS, dialectFor, platformInfo, rangeQueryFor, roleQueries, topProcessesQuery } from '../metrics'
import { useQueryMany, useQueryRangeMany, useRefresh } from '../hooks/usePrometheus'
import { SettleGate, SettleProvider } from '../hooks/useSettle'
import useAuth from '../hooks/useAuth'
import { formatRelative } from '../lib/format'
import { thresholdsFor } from '../lib/thresholds'
import { deviceTypeInfo, deviceTypeOf } from '../lib/deviceTypes'
import StatCard from './StatCard'
import { ServerServices } from './ServicesPanel'
import { ServerUpdates } from './UpdatesPanel'
import SpecsPanel from './SpecsPanel'
import TemperaturePanel from './TemperaturePanel'
import InterfacesPanel from './InterfacesPanel'
import UpsPanel from './UpsPanel'
import PduPanel from './PduPanel'
import SensorsPanel from './SensorsPanel'
import NasStoragePanel from './NasStoragePanel'
import WapClientsPanel from './WapClientsPanel'
import AddressesPanel from './AddressesPanel'
import DatabasePanel from './DatabasePanel'
import PanelBoundary from './PanelBoundary'
import ThresholdsPanel from './ThresholdsPanel'
import AlertHistoryPanel from './AlertHistoryPanel'
import ActivityPanel from './ActivityPanel'
import DeviceEventsPanel from './DeviceEventsPanel'
import DialogLoading from './DialogLoading'
import { BoardWidget } from './BoardPanel'

// Planned maintenance for this server: a dialog most visits never open.
const MaintenanceDialog = lazy(() => import('./MaintenanceDialog'))
import AvailabilityPanel from './AvailabilityPanel'
import TopProcessesPanel from './TopProcessesPanel'
import { ChartPanel, StatPanel } from './serverDetail/panels'
import { statusCard } from './serverDetail/status'
import DetailBanners from './serverDetail/DetailBanners'
import DetailIdentity from './serverDetail/DetailIdentity'
import DetailSettings from './serverDetail/DetailSettings'
import ServerActions from './ServerActions'

// Prometheus serialises every sample at full double precision -
// "13.098958333333343" - which is 18 bytes to say 13.1. Rounding in the query
// cuts a chart's payload roughly in half, and no chart here can show more
// than a tenth of a percent or a byte per second anyway.
const ROUND = { percent: 0.1, celsius: 0.1, 'bytes/sec': 1, count: 0.01, seconds: 1 }

const rounded = (promql, unit) => (ROUND[unit] ? `round(${promql}, ${ROUND[unit]})` : promql)

// A network device type's own panel, by lib/deviceTypes.js `panel`.
const TYPE_PANELS = {
  ups: { title: 'UPS', Panel: UpsPanel },
  pdu: { title: 'PDU load', Panel: PduPanel },
  sensors: { title: 'Sensors', Panel: SensorsPanel },
  nas: { title: 'Storage', Panel: NasStoragePanel },
  wap: { title: 'Wireless clients', Panel: WapClientsPanel },
}

/** A `{ warn, crit }` ceiling pair (lib/thresholds.js thresholdsFor) as StatCard's thresholds. */
const above = ({ warn, crit }) => ({ warn: { operator: '>', value: warn }, crit: { operator: '>', value: crit } })

// Every number and chart on this page arrives in two requests a tick: one
// batch of instant queries for the stat cards, the name and the temperatures,
// and one batch of range queries for the charts (backend/app/prom.py). It used
// to be one request per card and per chart - about twenty a refresh, each
// counted against the API's rate limit. The panels are handed their slice of
// a batch (`reading`: its rows, whether they are loading, its error) rather than
// asking for themselves, and each still fails on its own: a member that
// errors carries its own message, and a panel that throws while drawing is
// still caught by its own PanelBoundary.
//
// The page's parts - the panels it hands those slices to, the header's
// rows, the banners - are in serverDetail/, and what can be done to the
// machine is behind the action ball (ServerActions.jsx); this module is the
// page.

export default function ServerDetail({
  server,
  fleet = [],
  rangeMinutes,
  onBack,
  onDelete,
  onStateChange,
  onNameChange,
  onDomainChange,
  onHostChange,
  onRoleChange,
  onDeviceTypeChange,
  onThresholdsChange,
  onAgentUpdate,
  onOpenServer,
  onAddressesChange,
  onDatabasesChange,
  onMerge,
  domains = [],
}) {
  // Left to run uncompiled, as it always has. The React Compiler has never
  // compiled this page: submitName's try/finally (now in DetailIdentity) is
  // a statement it does not handle, and it skips the whole component when it
  // meets one. With the header's rows moved into components of their own,
  // it would compile them and the page for the first time - a change to how
  // the page renders, not to where its code lives, and one to make on its
  // own if it is made. The rows carry the same directive.
  'use no memo'
  const { canWrite, authenticated } = useAuth()
  const dialect = dialectFor(server.os)
  // Every instant query is scoped to this one machine, through its one active
  // address - a machine scraped at two addresses at once would otherwise show
  // every series twice. See scopeFor. A role the dialect lacks is null and
  // simply left out of the request. The charts are the exception: a history
  // spans address changes, so they are scoped by id and folded instead (see
  // rangeQueryFor).
  const q = roleQueries(server)
  // What a network device is (null for a server), and so which panel of its
  // own it has and which roles that panel reads (lib/deviceTypes.js).
  const deviceType = deviceTypeInfo(deviceTypeOf(server))
  const typeRoles = deviceType?.roles || []
  const typePanel = TYPE_PANELS[deviceType?.panel] || null

  const panels = DETAIL_PANELS.map((panel) => {
    const build = dialect[panel.role]
    if (!build) return null
    return {
      ...panel,
      // `load` is named differently per OS: load average on Linux, processor
      // queue length on Windows.
      title: panel.title || dialect.loadTitle || panel.role,
      query: rangeQueryFor(server, panel.role),
    }
  }).filter(Boolean)

  const uptimeQuery = q('uptime')

  // For a host that is down, everything on this page is asked at the last
  // moment it was up. Same queries, different timestamp: the stat cards show
  // the readings from that instant and the charts end there, showing the run
  // up to the outage rather than the flat line since. `asOf` is null for a
  // live host and for one with no history in the lookback, and every query
  // below treats null as "now".
  const { at } = useRefresh()
  // A lifecycle or domain change that the API refused - most often a session
  // that lapsed while the page sat open. The optimistic edit has already been
  // rolled back by then; without this the click would simply appear to do
  // nothing.
  const [actionError, setActionError] = useState(null)
  const attempt = (promise) => {
    setActionError(null)
    return Promise.resolve(promise).catch((err) => setActionError(err.message))
  }

  const asOf = server.status === 'down' && server.lastSeen != null ? server.lastSeen : null
  const asOfNote = asOf != null ? `as of ${formatRelative(at / 1000 - asOf)}` : undefined

  // The instant half of the page, as one batch.
  const instant = useQueryMany(
    {
      uptime: uptimeQuery,
      cpu: q('cpu'),
      memory: q('memory'),
      disk: q('disk'),
      // Read for the reported name below - Linux carries the hostname on
      // node_uname_info, so this query answers both questions on that dialect.
      osInfo: q('osInfo'),
      // What the machine calls itself. Windows publishes it as its own
      // series; Linux carries it on node_uname_info, which osInfo already
      // asks for. A host that has never been scraped reports neither, and
      // the rename control then offers no way back.
      hostInfo: q('hostInfo'),
      temperatures: q('temperatures'),
      agentHealth: q('agentHealth'),
      // The type's own panel's readings ride in the same batch.
      ...Object.fromEntries(typeRoles.map((role) => [role, q(role)])),
      // A UPS, a PDU or a sensor box shows the Interfaces panel only if it
      // reports an interface at all - most report their management port.
      ports: deviceType && !deviceType.ports ? q('interfaces') : null,
    },
    asOf
  )
  // A network device may or may not implement HOST-RESOURCES-MIB, so its CPU
  // and memory cards are shown once the answer says it does, rather than as
  // two dashes on every switch. Every other dialect always has both.
  const reports = (key) =>
    !dialect.inventoryNote || instant.loading || instant.rows(key).data.length > 0
  const reportedName =
    instant.rows('hostInfo').data[0]?.metric?.hostname ||
    instant.rows('osInfo').data[0]?.metric?.nodename ||
    null

  // The charts, as the other batch. Rounded in the query - see ROUND.
  // The Top processes chart's two measures ride along: same window, same
  // request, and its CPU / Memory toggle then has both answers on hand.
  const charts = useQueryRangeMany(
    {
      ...Object.fromEntries(panels.map((panel) => [panel.role, rounded(panel.query, panel.unit)])),
      topCpu: dialect.processCpu ? rounded(topProcessesQuery(server, 'processCpu', rangeMinutes), 'percent') : null,
      topMemory: dialect.processMemory ? topProcessesQuery(server, 'processMemory', rangeMinutes) : null,
    },
    rangeMinutes,
    asOf
  )

  const [planning, setPlanning] = useState(false)

  return (
    <div className="server-detail">
      {/* Which machine this is: back, the name, what it reports itself as,
          and the status. Its files, settings and lifecycle are the action
          ball's (ServerActions, below). One row on a desktop, a card on a
          phone (fleet.css .detail-head). */}
      <div className="detail-head">
        <DetailIdentity
          server={server}
          reportedName={reportedName}
          canWrite={canWrite}
          attempt={attempt}
          onBack={onBack}
          onNameChange={onNameChange}
          onOpenServer={onOpenServer}
        />
        {/* A viewer is told the role when it is not the default: a fact about
            the machine, not an action, so it stays here rather than in a
            panel that for a viewer holds only Export. A writer's is the
            picker in the panel. */}
        {!canWrite && (
          <DetailSettings server={server} fleet={fleet} domains={domains} canWrite={false} attempt={attempt} />
        )}
      </div>

      <ServerActions
        key={server.id}
        server={server}
        fleet={fleet}
        domains={domains}
        canWrite={canWrite}
        authenticated={authenticated}
        asOf={asOf}
        rangeMinutes={rangeMinutes}
        attempt={attempt}
        onDomainChange={onDomainChange}
        onHostChange={onHostChange}
        onRoleChange={onRoleChange}
        onDeviceTypeChange={onDeviceTypeChange}
        onStateChange={onStateChange}
        onDelete={onDelete}
        onPlan={() => setPlanning(true)}
      />

      <DetailBanners server={server} actionError={actionError} asOf={asOf} at={at} />

      {/* Everything below the banners appears at once, not panel by panel:
          the header is known from the inventory and shows immediately, the
          body waits for its queries' first answers (or 800 ms, whichever
          comes first) and then fades in whole. See useSettle.js. */}
      <SettleProvider maxMs={800}>
      <SettleGate className="detail-body">
      <div className="stat-grid">
        <StatCard
          id="up"
          title="Status"
          value={server.status === 'up' ? 1 : 0}
          unit="updown"
          {...statusCard(server)}
        />
        {uptimeQuery && (
          <StatPanel
            id="uptime"
            title={asOf != null ? 'Uptime at last scrape' : 'Uptime'}
            reading={instant.rows('uptime')}
            unit="seconds"
            color="var(--ok)"
            note={asOfNote}
          />
        )}
        {reports('cpu') && (
          <StatPanel
            id="cpu"
            title={asOf != null ? 'CPU, last known' : 'CPU now'}
            reading={instant.rows('cpu')}
            unit="percent"
            color="var(--ok)"
            thresholds={above(thresholdsFor(server, 'cpu'))}
            note={asOfNote}
          />
        )}
        {reports('memory') && (
          <StatPanel
            id="ram"
            title={asOf != null ? 'Memory, last known' : 'Memory now'}
            reading={instant.rows('memory')}
            unit="percent"
            color="var(--info)"
            thresholds={above(thresholdsFor(server, 'memory'))}
            note={asOfNote}
          />
        )}
        {/* A network device has no disks. */}
        {dialect.disk && (
          <StatPanel
            id="disk"
            title="Fullest disk"
            reading={instant.rows('disk')}
            unit="percent"
            color="var(--crit)"
            thresholds={above(thresholdsFor(server, 'disk'))}
            note={asOfNote}
          />
        )}
      </div>

      {/* The weeks behind the cards: how much of the last 7 and 30 days this
          machine answered. Always asked at now, even for a host that is down
          - the outage in progress is part of the figure. */}
      <BoardWidget id="availability">
      <PanelBoundary title="Availability" resetKey={server.id}>
        <AvailabilityPanel server={server} />
      </PanelBoundary>
      </BoardWidget>

      {/* One row: what the machine is, and the two running questions about it.
          The dialect decides which of the latter two exist at all, rather than
          the component guessing from the OS - only Windows has an update
          collector, and SNMP devices have neither - so the row is one, two or
          three cards wide and they share it equally either way. */}
      <div className="detail-findings">
        {/* Each panel fails on its own (PanelBoundary): one that cannot draw
            no longer takes the page, and the machine, down with it. */}
        <PanelBoundary title="Specifications" resetKey={server.id}>
          <SpecsPanel
            server={server}
            onAgentUpdate={onAgentUpdate ? (s, requested) => attempt(onAgentUpdate(s, requested)) : undefined}
          />
        </PanelBoundary>
        {dialect.temperatures && (
          <PanelBoundary title="Temperatures" resetKey={server.id}>
            <TemperaturePanel
              reading={instant.rows('temperatures')}
              health={instant.rows('agentHealth').data}
              virtual={platformInfo(server)}
            />
          </PanelBoundary>
        )}
        {dialect.servicesFailing && (
          <PanelBoundary title="Services" resetKey={server.id}>
            <ServerServices server={server} />
          </PanelBoundary>
        )}
        {dialect.updateCount && (
          <PanelBoundary title="Updates" resetKey={server.id}>
            <ServerUpdates server={server} />
          </PanelBoundary>
        )}
      </div>

      {/* What a UPS, a PDU, a sensor box, a NAS or an access point reports
          beyond its ports, in a panel of its own - drawn only once the
          device answers with something for it (DevicePanel). */}
      {typePanel && (
        <PanelBoundary title={typePanel.title} resetKey={server.id}>
          <typePanel.Panel readings={Object.fromEntries(typeRoles.map((role) => [role, instant.rows(role)]))} />
        </PanelBoundary>
      )}

      {/* A network device's ports: the thing a switch is for, so a panel of
          its own and the full width. Only the network dialect has these, and
          a type that is not for its ports (a UPS) shows them when it has one. */}
      {dialect.interfaces && (!deviceType || deviceType.ports || instant.rows('ports').data.length > 0) && (
        <PanelBoundary title="Interfaces" resetKey={`${server.id}|${rangeMinutes}`}>
          <InterfacesPanel server={server} rangeMinutes={rangeMinutes} asOf={asOf} />
        </PanelBoundary>
      )}

      {/* What the device said about itself - its traps and syslog, the flap
          between two polls that Interfaces cannot show. A network device's
          only, and signed in only: the API sends a signed-out browser none,
          since a syslog line is free text full of names and addresses. */}
      {authenticated && server.os === 'network' && (
        <BoardWidget id="events">
        <PanelBoundary title="Events" resetKey={server.id}>
          <DeviceEventsPanel server={server} />
        </PanelBoundary>
        </BoardWidget>
      )}

      {/* The panel is a list of a machine's addresses, and a signed-out
          browser is sent none - so it drew a heading, an empty PRIMARY chip
          and a paragraph explaining a list that was not there. There is no
          smaller version of this panel worth showing. */}
      {authenticated && (
        <BoardWidget id="addresses">
        <PanelBoundary title="Addresses" resetKey={server.id}>
          <AddressesPanel
            server={server}
            fleet={fleet}
            onAddressesChange={onAddressesChange}
            onMerge={onMerge}
          />
        </PanelBoundary>
        </BoardWidget>
      )}

      {/* Writers only, and only where there is a CPU, memory and disk to
          judge. Keyed by what is stored, so a change saved elsewhere
          replaces the form rather than being typed over. */}
      {/* Not for a network device: its CPU and memory, where it reports them
          at all, are judged by the network rules' own fixed lines. */}
      {canWrite && dialect.cpu && server.os !== 'network' && (
        <BoardWidget id="thresholds">
        <PanelBoundary title="Alert thresholds" resetKey={server.id}>
          <ThresholdsPanel
            key={JSON.stringify(server.thresholds ?? null)}
            server={server}
            onSave={onThresholdsChange}
          />
        </PanelBoundary>
        </BoardWidget>
      )}
      <BoardWidget id="history">
      <PanelBoundary title="Alert history" resetKey={server.id}>
        <AlertHistoryPanel server={server} />
      </PanelBoundary>
      </BoardWidget>
      {/* The databases this machine runs, from inside. Mounted for a row
          that lists one, for any Windows machine (whose exporter may report
          SQL Server unasked - the panel draws nothing if it does not), and
          for whoever may add one; the panel decides what, if anything, to
          show. Never for a network device, which runs nothing of ours - the
          Add-server dialog does not offer it one either. */}
      {!deviceType && (server.databases?.length > 0 || server.os === 'windows' || canWrite) && (
        <BoardWidget id="databases">
        <PanelBoundary title="Databases" resetKey={`${server.id}|${rangeMinutes}`}>
          <DatabasePanel
            server={server}
            rangeMinutes={rangeMinutes}
            asOf={asOf}
            onDatabasesChange={onDatabasesChange}
          />
        </PanelBoundary>
        </BoardWidget>
      )}

      {/* Who signed in and what they did, from the host agent. Admins and
          moderators - a command line can hold a password; the API refuses
          anyone who may not change this server, and the panel then hides -
          and only where an agent of ours runs. */}
      {canWrite && (server.os === 'linux' || server.os === 'windows') && (
        <BoardWidget id="activity">
        <PanelBoundary title="Activity" resetKey={server.id}>
          <ActivityPanel server={server} />
        </PanelBoundary>
        </BoardWidget>
      )}

      <div className="chart-grid">
        {panels.map((panel) => (
          <PanelBoundary key={panel.role} title={panel.title} resetKey={`${server.id}|${rangeMinutes}`}>
            <ChartPanel
              title={asOf != null ? `${panel.title} · until last scrape` : panel.title}
              reading={charts.rows(panel.role)}
              unit={panel.unit}
              color={panel.color}
            />
          </PanelBoundary>
        ))}
      </div>

      {/* What was using the machine, over the page's range - the chart that
          answers "what was busy at 03:00". Only where an exporter reports
          per-process costs: process-exporter on Linux, the service
          collector on Windows. */}
      {dialect.processCpu && (
        <BoardWidget id="processes">
        <PanelBoundary title="Top processes" resetKey={`${server.id}|${rangeMinutes}`}>
          <TopProcessesPanel
            readings={{ cpu: charts.rows('topCpu'), memory: charts.rows('topMemory') }}
            title={`Top ${String(dialect.usageTitle || 'processes').toLowerCase()}${asOf != null ? ' · until last scrape' : ''}`}
            usageKey={dialect.usageKey}
            windows={server.os === 'windows'}
          />
        </PanelBoundary>
        </BoardWidget>
      )}
      </SettleGate>
      </SettleProvider>
      {planning && (
        <Suspense fallback={<DialogLoading />}>
          <MaintenanceDialog server={server} canEdit={canWrite} onClose={() => setPlanning(false)} />
        </Suspense>
      )}
    </div>
  )
}
