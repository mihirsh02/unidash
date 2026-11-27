import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_RANGE_MINUTES, isNetworkSortOption, isRangeMinutes } from './config'
import { RefreshProvider, useActiveAlerts, useConnection } from './hooks/usePrometheus'
import useAlertNews from './hooks/useAlertNews'
import useAuth from './hooks/useAuth'
import useBoardLayout from './hooks/useBoardLayout'
import useDomains from './hooks/useDomains'
import useFleetFilters from './hooks/useFleetFilters'
import useHashRoute from './hooks/useHashRoute'
import useInventory from './hooks/useInventory'
import useRecentServers from './hooks/useRecentServers'
import useShortcuts from './hooks/useShortcuts'
import useSide from './hooks/useSide'
import { useConfigProblems } from './hooks/useStackDiagnostics'
import useStoredState from './hooks/useStoredState'
import useTour from './hooks/useTour'
import { stepsFor } from './lib/tour'
import { fleetSummary, liveFleet } from './lib/fleet'
import { alertsForFleet } from './lib/alertmanager'
import { staleMessage } from './lib/fetchState'
import { revealWhenDrawn } from './lib/reveal'
import { FOCUS_ALL, sideFleet, typeGroups } from './lib/side'
import AppDialogs from './components/AppDialogs'
import DashboardContent from './components/DashboardContent'
import FleetActions from './components/FleetActions'
import Header from './components/Header'
import LiveStatus from './components/LiveStatus'
import PageFooter from './components/PageFooter'
import Sidebar from './components/Sidebar'

// The first-run tour: a chunk of its own, fetched only when it is shown -
// once per browser, or when asked for again.
const Tour = lazy(() => import('./components/Tour'))

// ---------------------------------------------------------------------------
// The signed-in page: its own chunk.
// ---------------------------------------------------------------------------
// Split from App.jsx so that the sign-in page does not wait for it. A browser
// that is signed out needs React, the session and SignInPage to draw its
// first frame; this module and everything it imports - every panel, the
// rail, the top bar, the data hooks, about 55 KB gzipped - was downloaded
// and run in front of that frame all the same, and on a throttled phone it
// was a quarter of a second of the sign-in page's first paint. A signed-in
// load asks for it as soon as the session answers (App.jsx), and index.html
// preloads the session, so that is one step after the entry script rather
// than a round trip after it.
//
// The stylesheets stay imported by App.jsx and main.jsx, so the order of the
// cascade - and the one <style> block in index.html they are folded into - is
// exactly what it was.
// ---------------------------------------------------------------------------

// The network side's list controls keep their order under their own keys,
// and offer their own orders - its columns' (NETWORK_SORT_OPTIONS).
const NETWORK_FILTER_KEYS = { sortKey: 'networkSortBy', groupKey: 'networkGroupBy', isSort: isNetworkSortOption }

/** Which dialogs are open. One object rather than a boolean each, so the
 *  shell passes one thing down and AppDialogs reads one thing. `adding` is
 *  'network' rather than true when the Add dialog opens on a device. */
const NO_DIALOGS = {
  adding: false,
  scanning: false,
  signingIn: false,
  changingPassword: false,
  managingUsers: false,
  managingDomains: false,
  enrolling: false,
  palette: false,
  shortcuts: false,
}

/**
 * The shell: the rail, the header, which view is on screen, and which dialogs
 * are open. What the page shows and how it changes the inventory live in the
 * hooks and views it composes - useInventory owns the fleet and every edit to
 * it, useFleetFilters owns the list controls, useHashRoute owns the route,
 * DashboardContent draws whichever view is up, AppDialogs mounts the dialogs. This component decides between them and
 * passes things through; it no longer holds the logic of any of them.
 *
 * Everything below RefreshProvider, so these components can read the shared
 * clock. Refresh settings are owned by App (they configure the provider) and
 * passed down for the header controls to edit.
 */
function Dashboard({ refreshMs, onRefreshChange, onManualRefresh }) {
  // 'fleet' = the first page (alerts and every server); 'network' = the
  // network side's own overview; 'promql' = the ad-hoc query explorer,
  // reached from the rail; 'server' = one machine's detail page, reached from
  // a card or the header dropdown. Held in the URL, so a reload keeps it and
  // Back undoes it.
  const [route, navigate] = useHashRoute()
  // Which side of the dashboard is up, servers or network, and the switch
  // between them (hooks/useSide.js). "The overview" is the side's own.
  const { side, canSwitch, switchTo, overview: overviewRoute } = useSide(route, navigate)
  const [dialogs, setDialogs] = useState(NO_DIALOGS)
  const openDialog = useCallback((name) => setDialogs((d) => ({ ...d, [name]: true })), [])
  const closeDialog = useCallback((name) => setDialogs((d) => ({ ...d, [name]: false })), [])

  const [rangeMinutes, setRangeMinutes] = useStoredState(
    'rangeMinutes',
    DEFAULT_RANGE_MINUTES,
    isRangeMinutes
  )

  // Who is signed in and what they may do. The dashboard hides what a viewer
  // cannot use; the server refuses it regardless of what is on screen.
  const {
    user,
    authenticated,
    canWrite,
    isAdmin,
    isSideAdmin,
    adminsServers,
    managesAccounts,
    holdsAllDomains,
    domains: grantedDomains,
    setupRequired,
    degraded,
    apiUnreachable,
    authRequired,
    signOut,
  } = useAuth()
  const { domains, reload: reloadDomains } = useDomains()
  // What the API says is wrong with its configuration: a Super Admin's only
  // (anyone else asks nothing - /api/config is theirs), asked once here and
  // counted on the account menu's Admin panel and on the admin panel's
  // Monitoring stack tab, which lists them (hooks/useStackDiagnostics.js).
  const configProblems = useConfigProblems(isAdmin)

  const showFleet = useCallback(() => navigate(overviewRoute), [navigate, overviewRoute])

  const showQuery = useCallback(() => navigate({ view: 'promql', id: null }), [navigate])

  const showAvailability = useCallback(() => navigate({ view: 'availability', id: null }), [navigate])

  // Open one machine's detail page: from a card or the rail on the overview,
  // and from the detail page itself when following "runs on" to a host or a
  // guest.
  const openServer = useCallback((id) => navigate({ view: 'server', id }), [navigate])

  // The inventory, with every edit applied optimistically. Deleting a machine
  // whose page is open returns to the grid first, so the page is not left
  // showing a row that is about to vanish.
  const {
    fleet,
    live,
    loading,
    error,
    unreachable: inventoryUnreachable,
    at: inventoryAt,
    reload: reloadInventory,
    actions,
  } = useInventory({ beforeDelete: showFleet })

  // What other people did about alerts: a card at the top as it happens,
  // and "while you were away" on arrival (hooks/useAlertNews). Not while the
  // database is down - the record is in it.
  const news = useAlertNews({ enabled: authenticated && !degraded, me: user })
  const fleetNames = useMemo(() => new Map(fleet.map((s) => [s.id, s.name])), [fleet])
  const nameOf = useCallback((id) => fleetNames.get(id) || null, [fleetNames])

  // Signing in or out has to reach the panels, not just the chrome.
  //
  // Both keys, because they drive different things and it was picking one that
  // made the first attempt at this do nothing. The addresses on screen come
  // from the INVENTORY, and useServers keys that on a 20-second slot rather
  // than on the refresh clock - so bumping the clock alone left them up for
  // the rest of the slot. Measured before this: the API withheld them the
  // instant the cookie went, and the browser went on showing the ones it had
  // for twelve seconds, which on a wall display is exactly the window where
  // somebody signs out to hand the screen over.
  const sessionKey = `${authenticated}:${user || ''}`
  const firstSession = useRef(true)
  useEffect(() => {
    if (firstSession.current) {
      // Not on mount: the panels are already fetching, and a second request
      // for the same thing is waste rather than freshness.
      firstSession.current = false
      return
    }
    reloadInventory()
    onManualRefresh()
  }, [sessionKey, reloadInventory, onManualRefresh])

  // Asked once here and handed to both the Active alerts panel and the bell,
  // rather than each asking Alertmanager on every tick - and filtered once:
  // an alert for a machine the inventory has since parked is dropped (see
  // alertsForFleet for why the inventory gets the last word).
  const polledAlerts = useActiveAlerts()
  const fleetAlerts = useMemo(() => alertsForFleet(polledAlerts.alerts, fleet), [polledAlerts.alerts, fleet])
  const activeAlerts = useMemo(() => ({ ...polledAlerts, alerts: fleetAlerts }), [polledAlerts, fleetAlerts])

  // Is anything the page shows out of date? The inventory and the session
  // both come from the API; everything else from Prometheus, through it.
  // Either one not answering leaves the last copy on screen, said once, under
  // the header.
  const connection = useConnection()
  const apiDown = inventoryUnreachable || apiUnreachable
  const staleLine = staleMessage(
    { down: apiDown, at: inventoryAt },
    { down: connection.unreachable, at: connection.at }
  )

  // What the live region announces when it changes - firing alerts as the
  // Active alerts panel counts them, parked machines left out.
  const firingAlerts =
    activeAlerts.at == null ? null : fleetAlerts.filter((a) => a.state === 'active').length

  // The server side: the inventory without its network devices, counted and
  // filtered on its own - the network side has them.
  const serverFleet = useMemo(() => sideFleet(fleet, 'servers'), [fleet])
  const serverLive = useMemo(() => liveFleet(serverFleet), [serverFleet])
  const serverSummary = useMemo(() => fleetSummary(serverFleet), [serverFleet])
  const serverAlerts = useMemo(
    () => ({ ...activeAlerts, alerts: alertsForFleet(polledAlerts.alerts, serverFleet) }),
    [activeAlerts, polledAlerts.alerts, serverFleet]
  )
  const filters = useFleetFilters(serverFleet, domains)

  // The network side: its devices, counted and filtered on their own, so
  // nothing done there moves the server side - which is the inventory, the
  // counts and the filters exactly as they always were.
  const netFleet = useMemo(() => sideFleet(fleet, 'network'), [fleet])
  const netLive = useMemo(() => liveFleet(netFleet), [netFleet])
  const netSummary = useMemo(() => fleetSummary(netFleet), [netFleet])
  const netTypes = useMemo(() => typeGroups(netLive), [netLive])
  const netFilters = useFleetFilters(netFleet, domains, NETWORK_FILTER_KEYS)
  // What the network page is narrowed to by the rail's types or the strip's
  // chips (lib/side.js). Session-only, like the status filter.
  const [focus, setFocus] = useState(FOCUS_ALL)
  const onNetwork = side === 'network'
  // The list controls of the side on screen.
  const sideFilters = onNetwork ? netFilters : filters
  const sideLive = onNetwork ? netLive : serverLive

  // The tour this account is shown: its side, its role and its reach
  // (lib/tour.js stepsFor) - a viewer is not walked to buttons it does not
  // have, and a network account round the network side.
  const tourSteps = useMemo(
    () =>
      stepsFor({
        side: onNetwork ? 'network' : 'servers',
        canSwitch,
        canWrite,
        isAdmin,
        isSideAdmin,
        managesAccounts,
        allDomains: holdsAllDomains,
        domainNames: (grantedDomains || []).map((id) => domains.find((d) => d.id === id)?.name).filter(Boolean),
      }),
    [onNetwork, canSwitch, canWrite, isAdmin, isSideAdmin, managesAccounts, holdsAllDomains, grantedDomains, domains]
  )

  // Pulled out so the callbacks below depend on the stable functions, not
  // on the whole filters objects, which are new on every render.
  const { chooseStatus, clearFilters } = filters
  const { chooseStatus: chooseNetStatus, clearFilters: clearNetFilters } = netFilters
  const selectedId = route.view === 'server' ? route.id : null
  const selected = fleet.find((s) => s.id === selectedId) || null
  // Both overview addresses show the side's own overview: a held account on
  // the other one's address is corrected by useSide, and until then it is
  // not shown the side it cannot use.
  const routeView =
    route.view === 'fleet' || route.view === 'network' ? (onNetwork ? 'network' : 'fleet') : route.view
  // A link or a reload can name a server this inventory does not hold - it
  // was deleted, or it is in a domain this account cannot see. The overview
  // is shown instead, and everything that says which view is up (the h1, the
  // rail) says so too, rather than announcing a detail page that is not there.
  // The admin panel is the Super Admin's: anyone else who follows a link to
  // it lands on the overview (the API refuses them its routes regardless).
  const view =
    routeView === 'server' && !selected
      ? onNetwork ? 'network' : 'fleet'
      : routeView === 'admin' && !isAdmin
        ? onNetwork ? 'network' : 'fleet'
        : routeView
  const showAdmin = useCallback((tab = 'users') => navigate({ view: 'admin', id: tab }), [navigate])
  // Once the inventory has really answered, the link is corrected, so Back
  // and a reload stop landing on a server that is not there. Not before: on
  // a reload the fleet is empty for the moment the first read takes.
  const staleLink = route.view === 'server' && !selected && inventoryAt != null && !loading
  useEffect(() => {
    if (staleLink) navigate(overviewRoute, { replace: true })
  }, [staleLink, navigate, overviewRoute])

  // The keyboard: shortcuts heard on the whole page (lib/shortcuts.js), and
  // the command palette they open. "/" and "g a" land on the overview; the
  // palette's own moves reuse them.
  const { setSearch } = sideFilters
  const clearSearch = useCallback(() => setSearch(''), [setSearch])
  const togglePalette = useCallback(() => setDialogs((d) => ({ ...d, palette: !d.palette })), [])
  const openHelp = useCallback(() => openDialog('shortcuts'), [openDialog])
  const { focusSearch, showAlerts } = useShortcuts({
    view,
    showFleet,
    search: sideFilters.search,
    onClearSearch: clearSearch,
    paletteOpen: dialogs.palette,
    onPalette: togglePalette,
    onHelp: openHelp,
    onSide: canSwitch ? switchTo : null,
  })
  const recent = useRecentServers(selected?.id ?? null)
  // Who is asking, as the palette's entries read it (lib/palette.js
  // PaletteContext): what it offers, and - for Users - what an entry does.
  const paletteContext = useMemo(
    () => ({ view, side, canSwitch, canWrite, isAdmin, adminsServers, managesAccounts, authRequired, authenticated }),
    [view, side, canSwitch, canWrite, isAdmin, adminsServers, managesAccounts, authRequired, authenticated]
  )
  const startEdit = useBoardLayout()?.startEdit

  // The first-run tour: offered by itself on the first signed-in visit in
  // this browser, once the inventory has answered; replayed from the user
  // menu and the palette (hooks/useTour.js).
  const { tour, replay: replayTour, close: closeTour } = useTour(authenticated && inventoryAt != null)
  const tourGo = useCallback(
    (next, id) => (next === 'server' && id ? openServer(id) : showFleet()),
    [openServer, showFleet]
  )

  // What the palette chose is run once it has closed, not from inside it:
  // its dialog frame hands focus back as it goes, and a dialog the action
  // opens must take that control as the one to return to, not the palette's
  // field, which is about to be gone.
  const chosen = useRef(null)
  // The network side's Add device: the Add dialog opened on a device.
  const addDevice = useCallback(() => setDialogs((d) => ({ ...d, adding: 'network' })), [])

  const choose = useCallback(
    (entry) => {
      chosen.current = entry
      closeDialog('palette')
    },
    [closeDialog]
  )
  useEffect(() => {
    if (dialogs.palette || !chosen.current) return
    const entry = chosen.current
    chosen.current = null
    if (entry.kind === 'server') {
      openServer(entry.id)
      return
    }
    // The shell's side of lib/palette.js ACTIONS: each entry's run() is
    // handed these, and who is asking.
    entry.action.run(
      {
        go: (next) =>
          next === 'promql'
            ? showQuery()
            : next === 'availability'
              ? showAvailability()
              : String(next).startsWith('admin')
                ? showAdmin(String(next).split(':')[1] || 'users')
                : showFleet(),
        showAlerts,
        focusSearch,
        refresh: onManualRefresh,
        dialog: openDialog,
        addDevice,
        // A control on the page behind, by the name it carries.
        press: (command) => document.querySelector(`[data-command="${command}"]`)?.click(),
        // The board of the page on screen: an overview's, or server pages'.
        editLayout: () => startEdit?.(view === 'server' ? 'server' : view === 'network' ? 'network' : 'overview'),
        side: switchTo,
        tour: replayTour,
        signOut,
      },
      paletteContext
    )
  }, [
    dialogs.palette,
    paletteContext,
    openServer,
    showQuery,
    showAdmin,
    showAvailability,
    showFleet,
    showAlerts,
    focusSearch,
    onManualRefresh,
    openDialog,
    addDevice,
    startEdit,
    view,
    switchTo,
    replayTour,
    signOut,
  ])

  // Picking a category from the rail is a request to see those servers, so it
  // also returns to the grid — the rollup is visible from the detail and
  // PromQL pages, where a filter alone would appear to do nothing.
  const onStatusFilter = useCallback(
    (status) => {
      if (onNetwork) chooseNetStatus(status)
      else chooseStatus(status)
      showFleet()
    },
    [onNetwork, chooseNetStatus, chooseStatus, showFleet]
  )

  // A type in the rail, or a chip on the network page's strip: the same kind
  // of request, and it goes to the network overview for the same reason.
  const onFocus = useCallback(
    (next) => {
      setFocus(next)
      showFleet()
    },
    [showFleet]
  )
  const clearNetwork = useCallback(() => {
    clearNetFilters()
    setFocus(FOCUS_ALL)
  }, [clearNetFilters])

  // A port on the network overview opens its device's page at the
  // Interfaces panel, where the port is with the rest of the device's.
  const openInterfaces = useCallback(
    (id) => {
      openServer(id)
      revealWhenDrawn('.interfaces-panel')
    },
    [openServer]
  )

  // The brand mark is "take me back to the start": the whole fleet, nothing
  // hidden. Distinct from showFleet, which is also Back from a detail page —
  // there the filter you set on the way in should still be there on the way
  // out.
  const showHome = useCallback(() => {
    showFleet()
    if (onNetwork) clearNetwork()
    else clearFilters()
  }, [showFleet, onNetwork, clearNetwork, clearFilters])

  const onAdded = useCallback(
    (created) => {
      closeDialog('adding')
      reloadInventory()
      // Jump straight to what was just created — it reads "awaiting scrape"
      // for a few seconds, which is the honest state.
      openServer(created.id)
    },
    [closeDialog, reloadInventory, openServer]
  )

  // Editing domains can unassign servers, so the inventory is re-read too —
  // otherwise a deleted domain would linger on the cards until the next
  // mutation.
  const onDomainsChanged = useCallback(() => {
    reloadDomains()
    reloadInventory()
  }, [reloadDomains, reloadInventory])

  return (
    <div className="dashboard">
      <Sidebar
        fleet={onNetwork ? netFleet : serverFleet}
        summary={onNetwork ? netSummary : serverSummary}
        view={view}
        selectedId={selectedId}
        statusFilter={sideFilters.statusFilter}
        onStatusFilter={onStatusFilter}
        onSelectServer={openServer}
        onShowFleet={showFleet}
        onShowHome={showHome}
        onShowQuery={showQuery}
        onShowAvailability={showAvailability}
        onAddServer={() => openDialog('adding')}
        onScan={() => openDialog('scanning')}
        onEnrolmentCodes={() => openDialog('enrolling')}
        network={onNetwork ? { types: netTypes, focus, onFocus, onAddDevice: addDevice } : null}
      />

      <main className="main">
        {/* The document's one <h1>, and the only thing on the page that says
            what the page IS. Visually hidden because the rail's brand already
            says it to anyone who can see it, and a second copy in the layout
            would be noise - but a screen reader landing here was previously
            told nothing before the controls started. axe-core's one remaining
            violation on the dashboard.

            It names the view rather than the product, because "UniDash" is
            already the document title and repeating it would waste the one
            heading that orients somebody. */}
        <h1 className="visually-hidden">
          {view === 'promql'
            ? 'PromQL explorer'
            : view === 'network'
              ? 'Network overview'
            : view === 'server'
              ? 'Server detail'
              : view === 'availability'
                ? 'Availability'
                : view === 'admin'
                  ? 'Admin panel'
                  : 'Fleet overview'}
        </h1>
        <Header
          view={view}
          refresh={{ rangeMinutes, onRangeChange: setRangeMinutes, refreshMs, onRefreshChange, onManualRefresh }}
          account={{
            onSignIn: () => openDialog('signingIn'),
            onChangePassword: () => openDialog('changingPassword'),
            // The Super Admin's panel holds its Users and Audit log (and the
            // services and storage), so it has the one entry; a side admin
            // and a domain moderator keep Users for the accounts they manage.
            onAdminPanel: isAdmin ? () => showAdmin('users') : null,
            onManageUsers: managesAccounts && !isAdmin ? () => openDialog('managingUsers') : null,
            onTour: replayTour,
            configProblems,
          }}
          filters={{
            search: sideFilters.search,
            onSearchChange: sideFilters.setSearch,
            sortBy: sideFilters.sortBy,
            onSortChange: sideFilters.setSortBy,
            unhealthyOnly: sideFilters.unhealthyOnly,
            onUnhealthyToggle: sideFilters.setUnhealthyOnly,
            domains,
            domainFilter: sideFilters.domainFilter,
            onDomainFilter: sideFilters.setDomainFilter,
            onManageDomains: () => openDialog('managingDomains'),
            network: onNetwork,
          }}
          bell={{ fleet, onStatusFilter, activeAlerts }}
          staleLine={staleLine}
          sides={{ side, canSwitch, onSwitch: switchTo }}
        />
        <LiveStatus firing={firingAlerts} lost={Boolean(staleLine)} />

        {/* The overviews' ball: Export data, and the digest and monthly
            report sent now (FleetActions.jsx). */}
        {(view === 'fleet' || view === 'network') && (
          <FleetActions
            fleet={sideLive}
            domains={domains}
            domainFilter={sideFilters.domainFilter}
            network={onNetwork}
            authenticated={authenticated}
            canSend={isAdmin}
          />
        )}

        <DashboardContent
          view={view}
          selected={selected}
          degraded={degraded}
          error={error}
          inventoryUnreachable={inventoryUnreachable}
          live={live}
          servers={sideLive}
          rangeMinutes={rangeMinutes}
          domains={domains}
          actions={actions}
          onShowFleet={showFleet}
          onOpenServer={openServer}
          news={{ ...news, nameOf }}
          admin={
            isAdmin
              ? { tab: route.id, onTab: showAdmin, currentUser: user, fleetSize: live.length, configProblems }
              : null
          }
          overview={{
            fleet: serverFleet,
            live: serverLive,
            summary: serverSummary,
            visible: filters.visible,
            shown: filters.shown,
            loading,
            answeredAt: inventoryAt,
            groupBy: filters.groupBy,
            onGroupChange: filters.setGroupBy,
            groups: filters.groups,
            statusFilter: filters.statusFilter,
            activeAlerts: serverAlerts,
            onStatusFilter,
            onClearFilters: filters.clearFilters,
          }}
          network={
            view === 'network'
              ? {
                  fleet: netFleet,
                  live: netLive,
                  summary: netSummary,
                  visible: netFilters.visible,
                  loading,
                  answeredAt: inventoryAt,
                  statusFilter: netFilters.statusFilter,
                  activeAlerts,
                  focus,
                  onFocus,
                  onOpenInterfaces: openInterfaces,
                  onStatusFilter,
                  onClearFilters: clearNetwork,
                  onAddDevice: addDevice,
                }
              : null
          }
        />
        <PageFooter summary={onNetwork ? netSummary : serverSummary} network={onNetwork} />
      </main>

      <AppDialogs
        open={dialogs}
        close={closeDialog}
        setupRequired={setupRequired}
        domains={domains}
        live={live}
        currentUser={user}
        onAdded={onAdded}
        onScanAdded={reloadInventory}
        onDomainsChanged={onDomainsChanged}
        palette={{
          fleet: onNetwork ? netFleet : serverFleet,
          domains,
          recent,
          context: paletteContext,
          onChoose: choose,
        }}
      />

      {/* Only for a signed-in page: signing out mid-tour ends it. */}
      {tour && authenticated && (
        <Suspense fallback={null}>
          <Tour
            key={tour}
            start={tour}
            view={view}
            serverId={selected?.id ?? sideLive[0]?.id ?? null}
            steps={tourSteps}
            onGo={tourGo}
            onClose={closeTour}
          />
        </Suspense>
      )}
    </div>
  )
}

/**
 * The dashboard under its refresh clock. Everything below RefreshProvider can
 * read the shared clock; the refresh settings themselves are owned by App,
 * which configures the provider and passes them down for the header controls
 * to edit.
 */
export default function DashboardPage({ refreshMs, manualKey, onRefreshChange, onManualRefresh }) {
  return (
    // One clock drives every panel, so all queries share an evaluation time.
    <RefreshProvider refreshMs={refreshMs} manualKey={manualKey}>
      <Dashboard refreshMs={refreshMs} onRefreshChange={onRefreshChange} onManualRefresh={onManualRefresh} />
    </RefreshProvider>
  )
}
