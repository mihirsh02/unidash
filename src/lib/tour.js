// ---------------------------------------------------------------------------
// The first-run tour: what it shows, when it starts, and what it skips
// ---------------------------------------------------------------------------
// components/Tour.jsx draws it; this decides it. Pure but for the page it is
// handed, so which steps a page offers can be tested without a browser.
//
// Remembered per BROWSER, not per account: once skipped or finished here it
// does not come back here, and the same person on another browser, in a
// private window or after clearing site data is offered it again. That is
// the owner's choice (no database change), and the stored flag lives with the
// rest of the view settings (lib/storage.js), so blocked storage means it is
// offered on every visit rather than never.
// ---------------------------------------------------------------------------

import { readStored, writeStored } from './storage.js'

/** `unidash.tourSeen`: true once the tour was skipped or finished here. */
const SEEN_KEY = 'tourSeen'

/**
 * The steps for an account, in order: what it sees and what it may do, so a
 * viewer is not shown buttons it does not have and a network account is
 * walked round the network side. Each spotlights one real part of the screen,
 * found by a class or an attribute the component already carries - never by
 * heading text, which carries live tallies. `view` is the page the step is
 * on; the first step's is where the tour starts.
 *
 *   target  a selector; the first match that has a box is the one
 *
 * @param access
 *   side             the side on screen: 'servers' or 'network'
 *   canSwitch        the Servers | Network switch is there (a super admin)
 *   canWrite         may change what it sees (acknowledge, silence, the ball's actions)
 *   isAdmin          the super admin: every machine, the accounts, the audit log
 *   isSideAdmin      a Server admin or a Network admin: every machine on its
 *                    side, and its side's accounts - `side` says which
 *   managesAccounts  may open Users (a super admin, a side admin for its
 *                    side's accounts, or a domain moderator for its viewers)
 *   allDomains       a servers account granted every domain
 *   domainNames      the names of the domains it was granted, when it is not
 */
export function stepsFor({
  side = 'servers',
  canSwitch = false,
  canWrite = false,
  isAdmin = false,
  isSideAdmin = false,
  managesAccounts = false,
  allDomains = false,
  domainNames = [],
} = {}) {
  const network = side === 'network'
  const home = network ? 'network' : 'fleet'
  const machines = network ? 'devices' : 'servers'
  // Whose machines these are, as the account sees them. A side admin holds
  // its whole side, as the super admin does - only the one side.
  const reach = isAdmin || isSideAdmin
    ? network
      ? 'Every network device UniDash watches'
      : 'Every server UniDash watches'
    : network
      ? 'Every network device'
      : allDomains
        ? 'Every server'
        : domainNames.length
          ? `The servers in your ${domainNames.length === 1 ? 'domain' : 'domains'}, ${domainNames.join(', ')}`
          : 'The servers you have been given'
  const steps = []
  steps.push(
    network
      ? {
          id: 'servers',
          view: home,
          target: '.server-card:not(.card-skeleton), .host-row',
          title: 'Your network devices',
          text: `${reach}, grouped by kind: switches, firewalls, UPSs and the rest, only the kinds you have. Click one to open its page.`,
        }
      : {
          id: 'servers',
          view: home,
          // The card view, or a row in the list view; never a loading skeleton.
          target: '.server-card:not(.card-skeleton), .host-row',
          title: 'Your servers',
          text: `${reach}, one card each: its state, CPU, memory and disk. Click one to open its page.`,
        }
  )
  if (network) {
    steps.push({
      id: 'summary',
      view: home,
      target: '.net-strip',
      title: 'The network at a glance',
      text: 'Ports up, links that lost their link, links running hot and devices that rebooted. Each chip narrows the page to what it counts.',
    })
  }
  steps.push({
    id: 'alerts',
    view: home,
    // The board's own key for the panel (lib/board.js).
    target: '[data-ud-key="alerts"]',
    title: 'Active alerts',
    text: canWrite
      ? `What is firing on your ${machines}, worst first. Acknowledge one to say you are on it, or silence it for a while.`
      : `What is firing on your ${machines}, worst first. Acknowledging and silencing are for the people who look after them; you see who did.`,
  })
  if (network) {
    steps.push({
      id: 'ports',
      view: home,
      target: '[data-ud-key="portsDown"]',
      title: 'Ports and links',
      text: 'Ports that lost their link, the busiest links and the ones counting errors, across every device at once. A row opens that device at its Interfaces.',
    })
  } else {
    steps.push({
      id: 'changes',
      view: home,
      // The strip itself, not the empty row held for it while it loads.
      target: '.changes-strip:not(.changes-strip--pending)',
      title: 'What changed',
      text: 'Servers that went down or came back, and alerts that fired or resolved, since your last visit. Dismiss marks them as seen.',
    })
  }
  steps.push({
    id: 'fleet-actions',
    view: home,
    target: '.actions-ball',
    title: 'Overview actions',
    text: isAdmin
      ? 'The round button: this overview as an Excel workbook, and the weekly digest or the monthly report sent to Cliq now. The monitoring stack’s own health is in the admin panel.'
      : 'The round button: this overview as an Excel workbook, for the domain picked in the toolbar or all of them.',
  })
  if (canSwitch) {
    steps.push({
      id: 'side',
      view: home,
      target: '.side-switch',
      title: 'Servers | Network',
      text: 'Switches the whole dashboard between servers and network devices: each side has its own page, layout and counts. The bell covers both.',
    })
  }
  steps.push({
    id: 'palette',
    view: home,
    target: '.toolbar-search',
    title: 'Ctrl K',
    text: `Ctrl K (⌘ K on a Mac) opens the command palette: every one of your ${machines} and every action you can use, found by typing. / comes to this search box.`,
  })
  steps.push({
    id: 'actions',
    view: 'server',
    target: '.actions-ball',
    title: network ? 'Device actions' : 'Server actions',
    text: canWrite
      ? network
        ? 'On a device’s page this button holds what you can do to it: export its data, set its kind, plan maintenance, archive it.'
        : 'On a server’s page this button holds what you can do to it: export its data, file it under a domain, set its role, plan maintenance, archive it.'
      : `On a ${network ? 'device' : 'server'}’s page this button holds its export: the whole page as an Excel workbook.`,
  })
  if (managesAccounts) {
    steps.push({
      id: 'accounts',
      view: home,
      target: '.user-menu-button',
      title: isAdmin
        ? 'The admin panel'
        : isSideAdmin
          ? network
            ? 'Network accounts'
            : 'Server accounts'
          : 'Your viewers',
      text: isAdmin
        ? 'Your menu holds the Admin panel: Users - who can see which servers or the network - the Audit log of who changed what, the services, storage and backups, and the monitoring stack. Take the tour again from here too.'
        : isSideAdmin
          ? network
            ? 'Your menu holds Users: the viewers on the network side, which you can add, change and remove. Take the tour again from here too.'
            : 'Your menu holds Users: the domain moderators and viewers on the servers side and the domains they hold, which you can add, change and remove. Take the tour again from here too.'
          : 'Your menu holds Users: the viewers of your domains, which you can add and change. Take the tour again from here too.',
    })
  }
  return steps
}

/** A super admin's tour of the server side: what the tour showed before it knew the account. */
export const STEPS = stepsFor({ side: 'servers', canSwitch: true, canWrite: true, isAdmin: true, managesAccounts: true })

/**
 * Whether this load offers the tour by itself: signed in, never skipped or
 * finished in this browser, and not suppressed.
 *
 * `?tour=off` in the address suppresses it for that load. It is for tools
 * that load the page in a fresh profile and cannot reach its storage first,
 * such as Lighthouse, so a coach card is not what they measure.
 */
export function shouldOffer({ authenticated, search = '', seen = readStored(SEEN_KEY, false) }) {
  if (!authenticated || seen === true) return false
  return !/(?:^|[?&])tour=off(?:&|$)/.test(search)
}

/** Skipped or finished: not offered again in this browser. */
export const markSeen = () => writeStored(SEEN_KEY, true)

/** The element a step spotlights, or null when it is not on screen. */
export function findTarget(step, doc = document) {
  for (const el of doc.querySelectorAll(step.target)) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 || r.height > 0) return el
  }
  return null
}

/**
 * The steps this tour will walk, as indexes into `steps`: every step on the
 * overview (either side's) whose target is there, and the action ball's when
 * there is a machine to show it on. Worked out once, on the overview, so the count the
 * card shows ("2 / 5") does not change as it goes.
 *
 * @param present    (step) => whether its target is on the page
 * @param hasServer  whether a server page can be opened for the last step
 */
export function planSteps(steps, { present, hasServer }) {
  return steps
    .map((step, i) => [step, i])
    .filter(([step]) => (step.view === 'server' ? hasServer : present(step)))
    .map(([, i]) => i)
}

/**
 * Where the coach card goes beside a target, in viewport pixels: under it
 * when it fits, over it when that fits instead, then to its right or left
 * (a panel taller than the space around it), and otherwise at the foot of
 * the screen over it; never past either side, and never under the sticky
 * top bar.
 *
 * @param rect  the target's box (getBoundingClientRect)
 * @param card  { width, height } of the card
 * @param view  { width, height } of the viewport
 * @param top   the top bar's bottom edge: nothing is placed above it
 */
export function placeCard(rect, card, view, { gap = 12, margin = 12, top = 0 } = {}) {
  const floor = top + margin
  const clampLeft = (x) => Math.max(margin, Math.min(x, view.width - card.width - margin))
  const clampTop = (y) => Math.max(floor, Math.min(y, view.height - card.height - margin))
  const below = Math.max(rect.bottom + gap, floor)
  if (below + card.height <= view.height - margin) return { left: clampLeft(rect.left), top: below }
  const above = rect.top - gap - card.height
  if (above >= floor) return { left: clampLeft(rect.left), top: above }
  if (rect.right + gap + card.width <= view.width - margin) return { left: rect.right + gap, top: clampTop(rect.top) }
  if (rect.left - gap - card.width >= margin) return { left: rect.left - gap - card.width, top: clampTop(rect.top) }
  return { left: clampLeft(rect.left), top: clampTop(view.height - card.height - margin) }
}
