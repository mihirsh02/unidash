import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { formatAxis, formatTime, formatValue } from '../lib/format'
import { areaPath, describeChart, inferStep, linePath, parseLinePath, segmentPoints } from '../lib/chartGeometry'
import { FOCUSABLE } from '../lib/focusable'

// A dependency-free SVG line chart.
// series: [{ name, color, points: [{ t, v }] }]
// window: { start, end, step } in unix seconds - the range that was asked
//         for. Optional; without it the x-axis spans the data and the step is
//         inferred from the samples.
// title:  what the chart shows, for the heading of its Separate window.
//
// Two things beyond the line itself, both drawn here as part of the chart:
//
//   gradient   each series has an area under its line, filled with a fade of
//              the line's OWN colour, so it works in every theme without a
//              per-theme rule. The area is closed down to the baseline run by
//              run, so a line broken over an outage has no area across the gap
//              either. A fill on the line itself would not do: it closes each
//              run from its last point straight back to its first, shading the
//              chord rather than the area beneath.
//
//   separate   a chart with more than one series draws them on top of each
//              other, and offers a button in its panel's top-right that opens
//              a window with one chart per series. A window rather than an
//              in-place swap: the merged chart is what the page is laid out
//              around, and pushing three charts into its place shoved
//              everything below it down the page. The facets share the merged
//              chart's scale - that is the point: separated series stay
//              comparable with each other - and redraw with it on every
//              refresh, so an open window never goes stale.
function useElementWidth() {
  const ref = useRef(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const update = () => setWidth(el.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

const PAD = { top: 16, right: 16, bottom: 28, left: 56 }
const HOVER_RADIUS = 46

// An id may exist only once in a document, and `url(#id)` resolves to the
// first match - so every chart's gradients carry the chart's own id. useId's
// punctuation is not something to put inside url().
const safeId = (id) => id.replace(/[^a-zA-Z0-9_-]/g, '')

/**
 * A vertical fade from the line's colour to nothing.
 *
 * Overlapping areas stack, so a fill that reads well alone turns to mud at
 * three. It thins as the chart gets busier - which is also the nudge towards
 * the Separate control sitting right there. `count` is the merged chart's, in
 * the facets too, so a separated series is shaded as it was in the merge.
 */
function Gradient({ id, color, count }) {
  const top = 0.4 / Math.sqrt(Math.max(1, count))
  return (
    // Down the plot, not across it: the default objectBoundingBox units
    // make it span whatever height this particular area has.
    <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stopColor={color} stopOpacity={top.toFixed(3)} />
      <stop offset="55%" stopColor={color} stopOpacity={(top * 0.32).toFixed(3)} />
      <stop offset="100%" stopColor={color} stopOpacity="0" />
    </linearGradient>
  )
}

/** The grid, and the value and time labels: the same in the chart and its facets. */
function Axes({ gridLines, tGrid, width, height, unit }) {
  return (
    <>
      {/* Keyed by position: with a single sample every tick lands on the
          same coordinate, and equal keys would collapse the ticks. */}
      {gridLines.map(({ v, y: gy }, i) => (
        <g key={i}>
          <line x1={PAD.left} x2={width - PAD.right} y1={gy} y2={gy} className="chart-gridline" />
          <text x={PAD.left - 8} y={gy + 4} className="chart-axis" textAnchor="end">
            {formatAxis(v, unit)}
          </text>
        </g>
      ))}
      {tGrid.map(({ t, x: tx }, i) => (
        <text key={`${tx}-${i}`} x={tx} y={height - 8} className="chart-axis" textAnchor="middle">
          {formatTime(t)}
        </text>
      ))}
    </>
  )
}

/** One series' area and line. The area goes first, so the line is drawn over it. */
function Series({ s, count }) {
  return (
    <>
      {s.area && (
        <>
          <defs>
            <Gradient id={s.gradId} color={s.color} count={count} />
          </defs>
          <path className="ud-area" d={s.area} fill={`url(#${s.gradId})`} />
        </>
      )}
      <path
        className="chart-line"
        d={s.d}
        fill="none"
        stroke={s.color}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  )
}

/**
 * One series of the Separate window, drawn at the merged chart's size and
 * scaled into the facet by a viewBox - aspect ratio kept, deliberately:
 * stretching it squashes the axis labels, and the numbers down the side are
 * half the reason to separate the series.
 *
 * Its hover snaps to this series' own samples. Where the cursor is, is kept as
 * a fraction of the width rather than as a sample, so the marker stays under
 * a still cursor when a refresh brings new data, and moves to the new sample
 * there.
 */
function Facet({ s, geometry, count, unit }) {
  const { width, height, x, y, gridLines, tGrid, innerH } = geometry
  const [at, setAt] = useState(null)

  let best = null
  if (at != null) {
    for (const p of s.points) {
      if (!best || Math.abs(x(p.t) - at * width) < Math.abs(x(best.t) - at * width)) best = p
    }
  }
  const bx = best ? x(best.t) : 0
  const frac = (bx / width) * 100
  const pastMiddle = frac > 50

  const onPointerMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width) return
    // The facet is scaled by its viewBox, so the offset is taken as a share
    // of the drawn width, which is the same share of the user-space width.
    setAt((e.clientX - rect.left) / rect.width)
  }

  return (
    <div className="ud-facet">
      <span className="ud-facet-name">
        <span className="ud-facet-dot" style={{ background: s.color }} />
        {s.name}
      </span>
      <svg
        className="chart-svg ud-facet-svg"
        viewBox={`0 0 ${width} ${height}`}
        onPointerMove={s.points.length > 1 ? onPointerMove : undefined}
        onPointerLeave={() => setAt(null)}
        onPointerCancel={() => setAt(null)}
        role="img"
        aria-label={describeChart([s], unit)}
      >
        <Axes gridLines={gridLines} tGrid={tGrid} width={width} height={height} unit={unit} />
        <Series s={s} count={count} />
        {best && (
          <g className="ud-facet-hover">
            <line className="ud-facet-hover-line" x1={bx} x2={bx} y1={PAD.top} y2={PAD.top + innerH} />
            <circle cx={bx} cy={y(best.v)} r="3.5" fill={s.color} />
          </g>
        )}
      </svg>
      {best && (
        <div
          className="ud-facet-readout"
          style={{ left: pastMiddle ? 'auto' : `${frac}%`, right: pastMiddle ? `${100 - frac}%` : 'auto' }}
        >
          {`${formatTime(best.t)} · ${formatValue(best.v, unit)}`}
        </div>
      )}
    </div>
  )
}

/**
 * The Separate window. It says it is modal (aria-modal), so it behaves as one:
 * focus moves into it and comes back to whatever opened it, Escape closes it,
 * and Tab goes round the controls inside it rather than wandering off into
 * the page behind.
 *
 * The keys are caught at the document, in the capture phase, so the page's own
 * handlers - a dialog's Escape, say - never see a key meant for this. Portalled
 * to <body>: a panel on this theme can be a containing block for fixed
 * elements, and the window has to cover the page, not the panel.
 */
function SeparateWindow({ title, paths, geometry, unit, stacked, onClose }) {
  const windowRef = useRef(null)
  const closeRef = useRef(null)
  // The latest onClose, for listeners registered once.
  const close = useRef(onClose)
  useEffect(() => {
    close.current = onClose
  })

  useEffect(() => {
    const back = document.activeElement
    closeRef.current?.focus()

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        e.preventDefault()
        close.current()
        return
      }
      if (e.key !== 'Tab' || !windowRef.current) return
      const items = Array.from(windowRef.current.querySelectorAll(FOCUSABLE))
      e.preventDefault()
      if (!items.length) return
      const i = items.indexOf(document.activeElement)
      const next = e.shiftKey
        ? items[i <= 0 ? items.length - 1 : i - 1]
        : items[i === -1 || i === items.length - 1 ? 0 : i + 1]
      next.focus()
    }
    // Focus that arrives behind the window any other way is brought back in.
    const onFocusIn = (e) => {
      if (windowRef.current && !windowRef.current.contains(e.target)) closeRef.current?.focus()
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('focusin', onFocusIn)
      // Back to the Separate button, normally. A refresh can have replaced
      // it; then focus simply falls to the document.
      if (back && back.isConnected && typeof back.focus === 'function') back.focus()
    }
  }, [])

  return createPortal(
    <div
      className="ud-chart-overlay"
      // Click the ground to dismiss, but not a click that lands on the window.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="ud-chart-window" role="dialog" aria-modal="true" aria-label="Series, separated" ref={windowRef}>
        <div className="ud-chart-head">
          <span className="ud-chart-title">{`${title} — ${paths.length} series`}</span>
          <button type="button" className="ud-chart-close" aria-label="Close" onClick={onClose} ref={closeRef}>
            ✕
          </button>
        </div>
        <div className="ud-chart-body">
          {/* A facet is the merged chart scaled down, so one drawn from a long,
              low chart (a full-width panel, PromQL) is a sliver two-up: those
              take a row each too. */}
          <div className={stacked || geometry.width > geometry.height * 2.5 ? 'ud-facets ud-facets--stacked' : 'ud-facets'}>
            {paths.map((s) => (
              <Facet key={s.key} s={s} geometry={geometry} count={paths.length} unit={unit} />
            ))}
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}

export default function TimeSeriesChart({
  series = [],
  unit = 'raw',
  height = 220,
  loading = false,
  window: span = null,
  title = 'Series',
  // The Separate window draws one chart per row instead of two-up.
  stacked = false,
}) {
  const [containerRef, width] = useElementWidth()
  const [hover, setHover] = useState(null)
  const [separate, setSeparate] = useState(false)
  const chartId = safeId(useId())

  // One series is not a merge: the window closes when a refresh leaves fewer
  // than two, rather than showing one facet, and does not spring back open
  // if the second returns. Set during render, as React's docs recommend for
  // state that follows a prop - an effect would draw the stale window first.
  if (separate && series.length < 2) setSeparate(false)

  const allPoints = useMemo(() => series.flatMap((s) => s.points), [series])

  // The spacing of the samples in ms: the step the query asked for, or the
  // samples' own when there is no window. What tells an outage from the
  // ordinary distance between two readings.
  const stepMs = span?.step ? span.step * 1000 : inferStep(series.find((s) => s.points.length > 1)?.points)

  const spanStart = span ? span.start * 1000 : null
  const spanEnd = span ? span.end * 1000 : null
  const { minT, maxT, minV, maxV } = useMemo(() => {
    if (!allPoints.length) return { minT: 0, maxT: 0, minV: 0, maxV: 0 }
    let minT = Infinity
    let maxT = -Infinity
    let minV = Infinity
    let maxV = -Infinity
    for (const p of allPoints) {
      if (p.t < minT) minT = p.t
      if (p.t > maxT) maxT = p.t
      if (p.v < minV) minV = p.v
      if (p.v > maxV) maxV = p.v
    }
    const spanV = maxV - minV
    const padV = spanV === 0 ? Math.max(1, Math.abs(maxV) * 0.1) : spanV * 0.1
    if (spanV === 0) {
      minV -= padV
      maxV += padV
    } else {
      minV -= padV
      maxV += padV
    }
    // The window asked for, not the stretch that has samples. Drawn to the
    // data's own extent, a machine that came back ten minutes ago filled a
    // one-hour chart with ten minutes, and the outage before it - the thing
    // worth seeing - was not on the chart at all.
    if (spanStart != null && spanEnd > spanStart) {
      minT = Math.min(minT, spanStart)
      maxT = Math.max(maxT, spanEnd)
    }
    return { minT, maxT, minV, maxV }
  }, [allPoints, spanStart, spanEnd])

  const innerW = Math.max(0, width - PAD.left - PAD.right)
  const innerH = Math.max(0, height - PAD.top - PAD.bottom)

  // Scales live in a memo alongside everything derived from them, so the axis
  // ticks and the plotted points can never be drawn from different extents.
  const { x, y, gridLines, tGrid } = useMemo(() => {
    const scaleX = (t) => PAD.left + ((t - minT) / (maxT - minT || 1)) * innerW
    const scaleY = (v) => PAD.top + innerH - ((v - minV) / (maxV - minV || 1)) * innerH
    const count = 4

    return {
      x: scaleX,
      y: scaleY,
      gridLines: Array.from({ length: count + 1 }, (_, i) => {
        const v = maxV - (i / count) * (maxV - minV)
        return { v, y: scaleY(v) }
      }),
      tGrid: Array.from({ length: count + 1 }, (_, i) => {
        const t = minT + (i / count) * (maxT - minT)
        return { t, x: scaleX(t) }
      }),
    }
  }, [minT, maxT, minV, maxV, innerW, innerH])

  // Each series gets a React key of its position plus its name. The name
  // alone is not unique: a query can return two series that seriesName
  // renders identically (two sensors on one host with the same label, or two
  // series differing only in a label the name does not read), and duplicate
  // keys make React drop one of them. The position alone would be enough,
  // but the name keeps the key stable when a series is added in the middle.
  //
  // Each series is one path of one or more runs: the pen lifts wherever the
  // samples are further apart than the step allows (lib/chartGeometry.js).
  // The area is read back from the line's own path data, so the two can
  // never disagree about where a run starts, ends or breaks.
  const paths = useMemo(() => {
    const baseline = height - PAD.bottom
    return series.map((s, i) => {
      const d = linePath(segmentPoints(s.points, stepMs), x, y)
      return {
        ...s,
        key: `${i}:${s.name}`,
        d,
        area: areaPath(parseLinePath(d), baseline),
        gradId: `ud-grad-${chartId}-${i}`,
      }
    })
  }, [series, x, y, stepMs, height, chartId])

  const summary = useMemo(() => describeChart(series, unit), [series, unit])

  // The hover is a moment, not a point: the sample nearest the cursor fixes
  // the time, then every series reports what it had at (or nearest to) that
  // time, so a five-line chart shows five values, not the one line the
  // cursor happened to be closest to.
  //
  // Pointer events, not mouse ones: a pen or a finger dragged across the
  // plot reads it the same way a mouse does.
  const onPointerMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const mx = e.clientX - rect.left
    if (!allPoints.length) return
    let t = null
    let nearestDist = Infinity
    for (const p of allPoints) {
      const dist = Math.abs(x(p.t) - mx)
      if (dist < nearestDist) {
        nearestDist = dist
        t = p.t
      }
    }
    if (t == null || nearestDist >= HOVER_RADIUS) {
      setHover(null)
      return
    }
    // Series are sampled on the same step but may start or end at different
    // times; a series with no sample within a step of the moment is left out
    // rather than shown with a stale value.
    const step = stepMs || Infinity
    // Over `paths`, not `series`, so each row carries the keyed series and
    // the tooltip's rows key the same way the lines and legend do.
    const rows = []
    for (const s of paths) {
      let best = null
      for (const p of s.points) {
        if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p
      }
      if (best && Math.abs(best.t - t) <= step) rows.push({ series: s, point: best, py: y(best.v) })
    }
    setHover({ t, rows, mx, px: x(t) })
  }

  // Positioned against the PANEL, not the chart: it is rendered beside the
  // chart's box rather than inside it, and fleet.css makes a panel holding
  // one the positioned ancestor. In the panel's top-right, where the eye
  // already is after reading the title - and out of flow, because
  // `.panel-head` is `justify-content: space-between` and a third child in it
  // drags the title away from the left edge.
  const offer = width > 0 && series.length > 1
  const separateButton = offer ? (
    <button
      type="button"
      className="ud-separate-btn"
      onClick={() => setSeparate((open) => !open)}
      aria-expanded={separate}
      title={`Open each of these ${series.length} series in its own chart`}
    >
      {`▤ Separate (${series.length})`}
    </button>
  ) : null

  // One shape whether or not the width is known yet: the measured element
  // must stay the same element, or the ResizeObserver above is left watching
  // one React has thrown away.
  return (
    <>
      {separateButton}
      {/* The plot gets the fixed height; the legend flows beneath it. Sizing
          the whole container instead would push a multi-series legend out of
          the panel and over whatever follows. */}
      <div ref={containerRef} className="chart">
        <div className="chart-plot" style={{ height }}>
          {!width ? null : series.length === 0 ? (
            <div className="chart-empty">{loading ? 'Loading…' : 'No data'}</div>
          ) : (
            <svg
              width={width}
              data-reveal=""
              height={height}
              className="chart-svg"
              onPointerMove={onPointerMove}
              onPointerLeave={() => setHover(null)}
              // A picture to assistive tech, named by what it shows: each
              // series' latest reading and its range. The tooltip is for the
              // pointer; this is the same information for everyone else.
              role="img"
              aria-label={summary}
            >
              <Axes gridLines={gridLines} tGrid={tGrid} width={width} height={height} unit={unit} />
              {paths.map((s) => (
                <Series key={s.key} s={s} count={paths.length} />
              ))}
              {hover && (
                <g>
                  <line x1={hover.px} x2={hover.px} y1={PAD.top} y2={height - PAD.bottom} className="chart-hover-line" />
                  {hover.rows.map((r) => (
                    <circle key={r.series.key} cx={hover.px} cy={r.py} r="3.5" fill={r.series.color} />
                  ))}
                </g>
              )}
            </svg>
          )}
        </div>
        {width > 0 && series.length > 0 && (
          <div className="chart-legend">
            {paths.map((s) => (
              <span key={s.key} className="chart-legend-item">
                <span className="chart-legend-dot" style={{ background: s.color }} />
                {s.name}
              </span>
            ))}
          </div>
        )}
        {hover && (
          // Left of the cursor once past the middle, so the box never runs off
          // the right edge however many rows it holds.
          <div
            className={`chart-tooltip${hover.mx > width / 2 ? ' chart-tooltip--left' : ''}`}
            style={{ left: hover.mx > width / 2 ? undefined : hover.mx + 12, right: hover.mx > width / 2 ? width - hover.mx + 12 : undefined, top: PAD.top }}
          >
            <div className="chart-tooltip-time">{formatTime(hover.t)}</div>
            {hover.rows.map((r) => (
              <div key={r.series.key} className="chart-tooltip-row">
                <span className="chart-legend-dot" style={{ background: r.series.color }} />
                <span className="chart-tooltip-name">{r.series.name}</span>
                <strong>{formatValue(r.point.v, unit)}</strong>
              </div>
            ))}
          </div>
        )}
      </div>
      {separate && offer && (
        <SeparateWindow
          title={title}
          paths={paths}
          geometry={{ width, height, x, y, gridLines, tGrid, innerH }}
          unit={unit}
          stacked={stacked}
          onClose={() => setSeparate(false)}
        />
      )}
    </>
  )
}
