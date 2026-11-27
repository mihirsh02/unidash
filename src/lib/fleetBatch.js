// ---------------------------------------------------------------------------
// The fleet batch: live health for every server in one request
// ---------------------------------------------------------------------------
// What useFleetMetrics (hooks/usePrometheus.js) asks on every tick, and what
// App.jsx asks once ahead of the dashboard's chunk (lib/early.js), so the
// first frame of the grid is drawn with every card's status and rings rather
// than with placeholders. Out here so App.jsx can ask it without pulling in
// the data hooks. useFleetMetrics' comment says why the questions are these.
// ---------------------------------------------------------------------------

import { FLEET_JOB, FLEET_UP_JOBS } from '../config.js'
import { DIALECTS, fleetQuery, fleetTemperatures } from '../metrics.js'
import { normalizeInstant, queryBatch } from './prometheus.js'
import { MACHINE_LABELS, foldFleetMetrics } from './fleetMetrics.js'

// The hottest reading per part per server, for the cards' temperature bars.
// One query for the fleet, not one per host; the same metric on both OSes
// (see metrics.js), so no dialect union is needed. Built there, not here:
// the card and the detail page have to select the same sensors, and when this
// query was written out by hand they stopped doing so.
const FLEET_TEMPS = fleetTemperatures(FLEET_JOB)

// The DMI half of MACHINE_LABELS - the Windows pair is asked for separately,
// from its own metric.
const DMI_LABELS = MACHINE_LABELS.filter((l) => l !== 'manufacturer' && l !== 'model').join(', ')

// CPU, memory and disk as Prometheus records them (the unidash-fleet group in
// prometheus/alert.rules.yml): one series per server, both dialects under one
// name, worked out once per evaluation instead of on every tick of every open
// dashboard - and the very series the CPU and memory alert rules compare, so
// a card and its alert read the same number. `max by (server_id)` only folds
// the moment a rename leaves two server_names side by side.
export const RECORDED = Object.freeze({
  cpu: 'unidash:cpu_percent',
  memory: 'unidash:memory_percent',
  disk: 'unidash:disk_percent',
})

// The raw expressions the rules are recorded from, one per dialect joined with
// `or` - what this batch asked on every tick before the rules existed. Asked
// now only for a figure the recorded series cannot answer at all: a fresh
// Prometheus has recorded nothing until its first evaluation, and one running
// an older rules file records nothing ever.
export const RAW_FIGURES = Object.freeze({
  cpu: `max by (server_id) (${fleetQuery('cpu')})`,
  memory: `max by (server_id) (${fleetQuery('memory')})`,
  disk: `max by (server_id) (${fleetQuery('diskOverall')})`,
})

export const FLEET_QUERIES = Object.freeze({
  up: `max by (server_id) (up{job=~"${FLEET_UP_JOBS}"})`,
  // The recorded series cover the two server dialects. A network device's
  // CPU and memory (hrProcessorLoad, hrStorage) are asked for as they are:
  // few devices report them, and the network rules read them directly too.
  cpu: `max by (server_id) (${RECORDED.cpu}) or max by (server_id) (${DIALECTS.network.cpu({})})`,
  memory: `max by (server_id) (${RECORDED.memory}) or max by (server_id) (${DIALECTS.network.memory({})})`,
  disk: `max by (server_id) (${RECORDED.disk})`,
  uptime: `max by (server_id) (${fleetQuery('uptime')})`,
  // A network device's card counts its enabled ports instead of drawing a
  // disk ring (FleetOverview NetworkRings). Only the network dialect has
  // these, so on a fleet with no devices they return nothing.
  interfacesUp: fleetQuery('interfacesUp'),
  interfacesDown: fleetQuery('interfacesDown'),
  temps: FLEET_TEMPS,
  // What the machine is, for telling a WSL distribution or a virtual
  // machine from hardware (metrics.js platformOf): the kernel release,
  // and the firmware's vendor and product - node_dmi_info on Linux, the
  // agent's unidash_machine_info on Windows. Labels, not values: all
  // three series are always 1. One member rather than three, because
  // every member is a read against the rate limit and these never
  // change; fleetMetrics.js tells the rows apart by their labels, and
  // keeps only the ones named in MACHINE_LABELS (no serials, no UUIDs).
  platform: [
    `max by (server_id, release) (node_uname_info{job="${FLEET_JOB}"})`,
    `max by (server_id, ${DMI_LABELS}) (node_dmi_info{job="${FLEET_JOB}"})`,
    `max by (server_id, manufacturer, model) (unidash_machine_info{job="${FLEET_JOB}"})`,
  ].join(' or '),
})

/**
 * The figures to ask again from the raw expressions: the recorded ones that
 * answered, with nothing, while some server is up. A figure that failed is
 * not one of them - it keeps its last values (foldFleetMetrics) - and a
 * fleet with nothing up has nothing to record, so it is not asked twice.
 * Whole figures, not single servers: a machine missing from a recorded
 * series that has others is one added since the last evaluation, and is
 * there within 30 seconds, as soon as its raw rate has two samples to read.
 */
export function unrecorded(rows, errors = {}) {
  if (!(rows.up || []).some((row) => row.value === 1)) return []
  return Object.keys(RECORDED).filter((role) => !errors[role] && !(rows[role] || []).length)
}

/**
 * The batch at `time` (unix seconds), folded to one entry per server.
 * `previous` is the last answer, so a role that fails on this tick keeps the
 * values it had rather than blanking that figure on every card.
 */
export async function fetchFleetMetrics(time, signal, previous = {}) {
  // One request for all of them, fanned out by the API - see queryBatch.
  // A member that fails no longer fails the lot: one bad temperature or
  // kernel query used to throw here and blank every card in the grid.
  const first = await queryBatch(FLEET_QUERIES, time, signal)
  const errors = { ...first.errors }
  const roles = Object.keys(FLEET_QUERIES)
  const rows = Object.fromEntries(roles.map((role) => [role, normalizeInstant(first.data[role])]))
  const missing = unrecorded(rows, errors)
  if (missing.length) {
    // A second, small request, and one that may fail on its own: the first
    // answer is still good, and a figure it could not fill keeps its last
    // values as any failed member does.
    try {
      const again = await queryBatch(
        Object.fromEntries(missing.map((role) => [role, RAW_FIGURES[role]])),
        time,
        signal
      )
      for (const role of missing) {
        if (again.errors[role]) errors[role] = again.errors[role]
        else rows[role] = normalizeInstant(again.data[role])
      }
    } catch (err) {
      if (signal?.aborted) throw err
      for (const role of missing) errors[role] = err.message
    }
  }
  return foldFleetMetrics(roles, rows, errors, previous)
}
