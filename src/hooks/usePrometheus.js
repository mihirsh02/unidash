// ---------------------------------------------------------------------------
// Data-fetching hooks
// ---------------------------------------------------------------------------
// Every panel shares ONE refresh clock, published through RefreshProvider. That
// matters for more than tidiness:
//
//   * A window derived from a bare Date.now() changes on every render, so an
//     effect keyed on it re-fires forever — fetch, setState, render, fetch.
//     Deriving it from a tick that only advances on the interval makes the
//     effect dependencies stable.
//   * Panels share one evaluation timestamp, so the fleet grid, the stat cards
//     and the right edge of every chart describe the same instant.
//
// The hooks themselves live in prometheus/, one module per concern:
//
//   fetch.js     useFetch, the request plumbing all of them share
//   refresh.js   RefreshProvider and useRefresh (the clock), and the feeds
//                beside it: useTargets, useConnection
//   queries.js   useQueryMany, useQueryRangeMany, useAdHocQuery
//   stack.js     useStackHealth
//   alerts.js    useActiveAlerts
//   fleet.js     useFleet, and the inventory and fleet queries it joins
//
// This module is what the rest of the app imports them from.
// ---------------------------------------------------------------------------

export { RefreshProvider, useConnection, useRefresh, useTargets } from './prometheus/refresh'
export { useAdHocQuery, useQueryMany, useQueryRangeMany } from './prometheus/queries'
export { useStackHealth } from './prometheus/stack'
export { useActiveAlerts } from './prometheus/alerts'
export { useFleet } from './prometheus/fleet'
