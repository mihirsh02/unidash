// ---------------------------------------------------------------------------
// Chart geometry, without the DOM
// ---------------------------------------------------------------------------
// The chart component draws a line and the area under it, and both need the
// same answer to "where does this line break", so the answer lives here,
// where it can be tested under plain Node.
//
// A series is drawn as ONE <path class="chart-line"> whose data is a run of
// segments, each starting with an M. It used to be a <polyline>, which cannot
// have a gap: Prometheus returns nothing for the minutes a machine was down,
// the missing samples were dropped, and the line was joined straight across
// the outage - a confident diagonal through exactly the stretch nobody had a
// reading for. One element per series still.
// ---------------------------------------------------------------------------

// With its extension, so the module also loads under plain Node for tests/.
import { formatValue } from './format.js'

/**
 * A gap is anything wider than this many steps. More than one, because
 * Prometheus aligns samples to the step and a scrape arriving late shifts one
 * sample by a fraction of it; less than two, because a single missing sample
 * is already a reading nobody took.
 */
export const GAP_FACTOR = 1.5

/**
 * The typical spacing of a series' samples, in its own time unit: the median
 * gap, so a few outages cannot drag it upwards. null for fewer than two points.
 */
export function inferStep(points) {
  if (!points || points.length < 2) return null
  const gaps = []
  for (let i = 1; i < points.length; i += 1) gaps.push(points[i].t - points[i - 1].t)
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)] || null
}

/**
 * Split time-ordered points into runs with no gap wider than GAP_FACTOR
 * steps. `step` is in the points' time unit; without one it is inferred from
 * the points themselves. Always returns at least one run for a non-empty
 * series, and a lone sample between two gaps is a run of its own.
 */
export function segmentPoints(points, step = null) {
  if (!points?.length) return []
  const spacing = step || inferStep(points)
  if (!spacing) return [points.slice()]
  const limit = spacing * GAP_FACTOR
  const runs = [[points[0]]]
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].t - points[i - 1].t > limit) runs.push([])
    runs[runs.length - 1].push(points[i])
  }
  return runs
}

const num = (n) => String(Math.round(n * 100) / 100)

/**
 * SVG path data for the runs, through the scales `x` and `y`. Every run
 * starts with its own M, which is what lifts the pen over a gap. A run of one
 * sample is drawn as a zero-length stroke; with a round line cap that is a
 * dot, so a reading between two outages is still visible.
 */
export function linePath(runs, x, y) {
  return runs
    .filter((run) => run.length)
    .map((run) => {
      const [first, ...rest] = run
      const head = `M${num(x(first.t))},${num(y(first.v))}`
      if (!rest.length) return `${head} h0`
      return `${head} L${rest.map((p) => `${num(x(p.t))},${num(y(p.v))}`).join(' L')}`
    })
    .join(' ')
}

/**
 * The runs back out of path data written by linePath, as `[{ x, y }]` per
 * run in user units. The area under a line is built from this, so it follows
 * the line's own rounded coordinates exactly. A zero-length `h0` adds
 * nothing; anything it does not recognise is skipped rather than guessed at.
 */
export function parseLinePath(d) {
  const runs = []
  const tokens = String(d || '').match(/[MLh]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || []
  let current = null
  let command = null
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok === 'M' || tok === 'L' || tok === 'h') {
      command = tok
      if (tok === 'h') i += 1 // its one argument; a zero-length stroke
      continue
    }
    const px = Number(tok)
    const py = Number(tokens[i + 1])
    i += 1
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue
    if (command === 'M' || !current) {
      current = []
      runs.push(current)
    }
    current.push({ x: px, y: py })
    // Coordinates after an M without a new letter are implicit L's.
    if (command === 'M') command = 'L'
  }
  return runs
}

/**
 * The area under each run, closed down to `baseline`, as one path. A run of
 * one point has no area and is left out - closing it would draw a hairline
 * down to the axis. null when no run has an area at all.
 */
export function areaPath(runs, baseline) {
  const parts = runs
    .filter((run) => run.length >= 2)
    .map((run) => {
      const first = run[0]
      const last = run[run.length - 1]
      return `M${run.map((p) => `${p.x},${p.y}`).join(' L')} L${last.x},${baseline} L${first.x},${baseline} Z`
    })
  return parts.length ? parts.join(' ') : null
}

/**
 * A chart in words, for its aria-label: each series' latest reading and its
 * range over the window. A screen reader otherwise got an unlabelled picture,
 * and the numbers the chart exists to show were nowhere in the page's text.
 */
export function describeChart(series, unit) {
  const drawn = (series || []).filter((s) => s.points?.length)
  if (!drawn.length) return 'Chart with no data'
  const parts = drawn.map((s) => {
    let min = Infinity
    let max = -Infinity
    for (const p of s.points) {
      if (p.v < min) min = p.v
      if (p.v > max) max = p.v
    }
    const last = s.points[s.points.length - 1].v
    return `${s.name}: latest ${formatValue(last, unit)}, low ${formatValue(min, unit)}, high ${formatValue(max, unit)}`
  })
  return `Chart of ${drawn.length} series. ${parts.join('; ')}.`
}
