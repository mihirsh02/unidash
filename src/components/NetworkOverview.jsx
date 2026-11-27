import { useMemo } from 'react'
import useAuth from '../hooks/useAuth'
import useNetworkFleet from '../hooks/useNetworkFleet'
import { BoardSlot } from '../hooks/useBoardLayout'
import { NETWORK, labelOf } from '../lib/board'
import { isParked } from '../lib/fleet'
import { busiestLinks, devicesIn, errorsAndDiscards, portsDown } from '../lib/interfaces'
import { foldTypeReadings } from '../lib/networkFleet'
import { applyFocus, deviceHeading, portTotals, rebootedToday, typeGroups } from '../lib/side'
import ActiveAlertsPanel from './ActiveAlertsPanel'
import FleetOverview from './FleetOverview'
import PanelBoundary from './PanelBoundary'
import TargetsPanel from './TargetsPanel'
import NetworkStrip from './network/NetworkStrip'
import { BusiestLinksPanel, ErrorsPanel, PortsDownPanel } from './network/PortPanels'
import { TypePanel } from './network/TypePanels'
import { PlusIcon, RouterIcon } from './Icons'
import '../network.css'

const NETWORK_SCOPE = 'network'

/** The types with a panel of their own, in the order the page draws them,
 *  and the board key each panel has (lib/board.js NETWORK_PANELS). */
const TYPE_PANEL_KEYS = Object.freeze({ ups: 'ups', pdu: 'pdu', sensor: 'sensors', nas: 'nas' })

/**
 * The network side's overview, at #/network: the network devices alone, with
 * a summary strip over its own board (lib/board.js NETWORK) - Devices, their
 * alerts, every device's ports at once, their SNMP targets, and a panel for
 * each kind of device whose summary is not its ports.
 *
 * What is on the page follows three narrowings, in this order: the toolbar
 * and the rail's rollup (`visible`, from the network side's own
 * useFleetFilters), then the strip's or the rail's focus (a type, or a port
 * fact). Every panel lists only the devices left, as every panel under the
 * servers' grid lists only the servers it shows.
 *
 * The server side is untouched by all of this: nothing here is drawn there,
 * and its board, its filters and its remembered counts are its own.
 *
 * @param live     the network devices the page can show (not archived or in the trash)
 * @param visible  those the toolbar and the rollup leave, in the chosen order
 * @param focus    lib/side.js: 'all', 'type:<key>', 'lostLink', 'saturated', 'rebooted'
 */
export default function NetworkOverview({
  fleet,
  live,
  summary,
  visible,
  loading,
  error,
  answeredAt,
  statusFilter,
  activeAlerts,
  focus,
  onFocus,
  onOpenServer,
  onOpenInterfaces,
  onStatusFilter,
  onClearFilters,
  onAddDevice,
}) {
  const { canWrite } = useAuth()
  const firstLoad = loading && fleet.length === 0

  // The types present, over what the toolbar leaves - so the strip's chips
  // and what pressing them shows are the same devices.
  const types = useMemo(() => typeGroups(visible), [visible])
  const typeKeys = types.map((t) => t.key)
  const net = useNetworkFleet(fleet.length > 0, typeKeys)

  const lostRows = net.ports.rows('lostLink')
  const errorRows = net.ports.rows('errors')
  const discardRows = net.ports.rows('discards')
  const busiestRows = net.links.rows('busiest')
  const speedRows = net.links.rows('busiestSpeed')
  const saturatedRows = net.links.rows('saturated')

  // The devices whose port facts are news: the toolbar's, less the inactive
  // ones. An inactive device is still scraped and its ports still listed -
  // last, and marked - but its lost link is not a problem, so the strip does
  // not count it and pressing the count does not show it: the way
  // fleetSummary leaves a parked machine out of up and down.
  const countedIds = useMemo(() => new Set(visible.filter((s) => !isParked(s)).map((s) => s.id)), [visible])
  const facts = useMemo(() => {
    const counted = (rows) => rows.filter((r) => countedIds.has(r.metric?.server_id))
    return { lostLink: devicesIn(counted(lostRows.data)), saturated: devicesIn(counted(saturatedRows.data)) }
  }, [lostRows.data, saturatedRows.data, countedIds])
  const focused = useMemo(() => applyFocus(visible, focus, facts), [visible, focus, facts])
  // A section per type, only for the types left.
  const groups = useMemo(
    () => typeGroups(focused).map((t) => ({ key: t.key, label: t.plural, servers: t.servers })),
    [focused]
  )
  const shown = useMemo(() => groups.flatMap((g) => g.servers), [groups])
  const shownIds = useMemo(() => new Set(shown.map((s) => s.id)), [shown])
  // For the port tables, which name a device per row by its id: whether it is
  // inactive, and so marked and listed last.
  const shownById = useMemo(() => new Map(shown.map((s) => [s.id, s])), [shown])

  // The strip counts what the toolbar leaves, before any focus: a chip's
  // number is what pressing it would show. A count whose question has not
  // been answered - still asking, or Prometheus not answering - is a dash,
  // never a reassuring 0. Inactive devices are left out (countedIds above).
  const unknown = (batch) => Boolean(batch.error) || !batch.answered
  const stripFacts = {
    lostLink: unknown(lostRows) ? null : portsDown(lostRows.data, countedIds).length,
    saturated: unknown(saturatedRows)
      ? null
      : saturatedRows.data
          .filter((r) => countedIds.has(r.metric?.server_id))
          .reduce((sum, r) => sum + (Number(r.value) || 0), 0),
    rebooted: visible.filter(rebootedToday).length,
  }

  const onPort = onOpenInterfaces || onOpenServer

  // No devices at all, once the inventory has said so: one card, and the way
  // to add the first. Not while the inventory has never answered - that is
  // not an empty network, and the Devices panel says so itself.
  if (!fleet.length && !firstLoad && answeredAt != null) {
    return (
      <div className="empty-state net-empty">
        <RouterIcon />
        <h2>No network devices yet</h2>
        <p>
          Add a switch, router or firewall: it needs SNMP v2c or v3 reachable on UDP 161 from the
          UniDash host.
        </p>
        {canWrite && (
          <button type="button" className="primary-btn" onClick={() => onAddDevice()}>
            <PlusIcon />
            Add device
          </button>
        )}
      </div>
    )
  }

  const byType = new Map(groups.map((g) => [g.key, g.servers]))

  return (
    <>
      {fleet.length > 0 && (
        <NetworkStrip
          total={visible.length}
          types={types}
          ports={portTotals(visible)}
          facts={stripFacts}
          focus={focus}
          onFocus={onFocus}
        />
      )}
      <BoardSlot id="devices" scope={NETWORK_SCOPE}>
        <PanelBoundary title="Devices">
          <FleetOverview
            fleet={fleet}
            live={live}
            summary={summary}
            visible={focused}
            loading={loading}
            error={error}
            answeredAt={answeredAt}
            onOpenServer={onOpenServer}
            groupBy="type"
            groups={groups}
            statusFilter={statusFilter}
            onStatusFilter={onStatusFilter}
            onClearFilters={onClearFilters}
            title="Devices"
            TitleIcon={RouterIcon}
            noun="devices"
            countKey="networkCount"
            headingFor={deviceHeading}
          />
        </PanelBoundary>
      </BoardSlot>
      <BoardSlot id="alerts" scope={NETWORK_SCOPE}>
        <PanelBoundary title="Active alerts">
          <ActiveAlertsPanel
            shown={shown}
            activeAlerts={activeAlerts}
            ready={!firstLoad}
            countKey="networkAlertCount"
          />
        </PanelBoundary>
      </BoardSlot>
      {fleet.length > 0 && (
        <>
          <BoardSlot id="portsDown" scope={NETWORK_SCOPE}>
            <PanelBoundary title="Ports down">
              <PortsDownPanel
                rows={portsDown(lostRows.data, shownIds)}
                devices={shownById}
                batch={lostRows}
                onOpen={onPort}
              />
            </PanelBoundary>
          </BoardSlot>
          <BoardSlot id="busiest" scope={NETWORK_SCOPE}>
            <PanelBoundary title="Busiest links">
              <BusiestLinksPanel
                rows={busiestLinks(busiestRows.data, speedRows.data, shownIds)}
                devices={shownById}
                batch={busiestRows}
                onOpen={onPort}
              />
            </PanelBoundary>
          </BoardSlot>
          <BoardSlot id="errors" scope={NETWORK_SCOPE}>
            <PanelBoundary title="Errors and discards">
              <ErrorsPanel
                rows={errorsAndDiscards(errorRows.data, discardRows.data, shownIds)}
                devices={shownById}
                batch={errorRows}
                onOpen={onPort}
              />
            </PanelBoundary>
          </BoardSlot>
          <BoardSlot id="targets" scope={NETWORK_SCOPE}>
            <PanelBoundary title="Targets">
              <TargetsPanel shown={shown} />
            </PanelBoundary>
          </BoardSlot>
          {Object.entries(TYPE_PANEL_KEYS)
            .filter(([type]) => byType.has(type))
            .map(([type, panelKey]) => (
              <BoardSlot key={type} id={panelKey} scope={NETWORK_SCOPE}>
                <PanelBoundary title={labelOf(panelKey, NETWORK)}>
                  <TypePanel
                    type={type}
                    devices={byType.get(type)}
                    readings={foldTypeReadings(type, (k) => net.readings.rows(k).data, net.asked)}
                    batch={net.readings.rows(Object.keys(net.asked).find((k) => k.startsWith(`${type}.`)) || '')}
                    onOpen={onOpenServer}
                  />
                </PanelBoundary>
              </BoardSlot>
            ))}
        </>
      )}
    </>
  )
}
