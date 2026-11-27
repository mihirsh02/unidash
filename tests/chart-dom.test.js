// TimeSeriesChart rendered by React into jsdom: the gradient areas under its
// lines and the Separate window. Both used to be patched onto the SVG after
// the fact by lib/charts.js, and regressed whenever React re-rendered the
// lines underneath them - so the cases here are the ones that broke then:
// a series dropped, a series added in front, a line broken over an outage.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render, inAct, click } from './support/dom.js'

let h
let TimeSeriesChart
let view = null

before(async () => {
  installDom()
  // jsdom lays nothing out, so every element is 0 px wide and the chart
  // would wait forever for a width to draw at.
  Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 })
  ;({ createElement: h } = await import('react'))
  ;({ default: TimeSeriesChart } = await import('../src/components/TimeSeriesChart.jsx'))
})

afterEach(async () => {
  await view?.unmount()
  view = null
  document.body.innerHTML = ''
})

const HEIGHT = 200
// PAD.bottom in TimeSeriesChart.jsx: the plot's baseline.
const BASELINE = HEIGHT - 28

/** A series sampled every 60 s, with `gaps` (indexes) left out. */
function series(name, color, values, gaps = []) {
  const points = values
    .map((v, i) => ({ t: 1_700_000_000_000 + i * 60_000, v }))
    .filter((_, i) => !gaps.includes(i))
  return { name, color, points }
}

/** The chart as ServerDetail's ChartPanel mounts it: straight inside a panel. */
const panel = (list, props = {}) =>
  h(
    'section',
    { className: 'panel chart-panel' },
    h('div', { className: 'panel-head' }, h('div', { className: 'panel-title' }, 'CPU')),
    h(TimeSeriesChart, { series: list, unit: 'percent', height: HEIGHT, title: 'CPU', ...props })
  )

async function draw(list, props) {
  if (view) await view.rerender(panel(list, props))
  else view = await render(panel(list, props))
  return view.container.querySelector('.chart-svg')
}

const kinds = (svg) =>
  Array.from(svg.children)
    .filter((n) => n.classList.contains('ud-area') || n.classList.contains('chart-line'))
    .map((n) => (n.classList.contains('ud-area') ? 'area' : 'line'))

/** Every run of a line's path, as its points - to check an area against it. */
const runsOf = (d) => d.split(/(?=M)/).map((run) => run.trim())

test('each line has one area directly in front of it, filled from its own colour', async () => {
  const svg = await draw([series('a', '#ff0000', [10, 20, 15]), series('b', '#00ff00', [50, 60, 55])])
  assert.deepEqual(kinds(svg), ['area', 'line', 'area', 'line'])
  for (const area of svg.querySelectorAll('.ud-area')) {
    const line = area.nextElementSibling
    assert.ok(line.classList.contains('chart-line'))
    // The gradient is the line's colour, found by the id the area points at.
    const id = area.getAttribute('fill').match(/^url\(#(.+)\)$/)[1]
    const stops = svg.querySelectorAll(`[id="${id}"] stop`)
    assert.equal(stops.length, 3)
    assert.equal(stops[0].getAttribute('stop-color'), line.getAttribute('stroke'))
    // Down to the baseline from the line's own ends.
    const d = area.getAttribute('d')
    assert.ok(d.startsWith(line.getAttribute('d').replace(/ L/g, ' L')), 'the area follows the line')
    assert.match(d, new RegExp(`L[\\d.]+,${BASELINE} L[\\d.]+,${BASELINE} Z$`))
  }
  // Two series, so each fill is thinned: 0.4 / sqrt(2).
  assert.equal(svg.querySelector('stop').getAttribute('stop-opacity'), '0.283')
})

test('a line broken over an outage gets an area per run, and none across the gap', async () => {
  const svg = await draw([series('a', '#123456', [1, 2, 3, 4, 5, 6, 7, 8], [3, 4])], {
    window: { start: 1_700_000_000, end: 1_700_000_420, step: 60 },
  })
  const line = svg.querySelector('.chart-line').getAttribute('d')
  const area = svg.querySelector('.ud-area').getAttribute('d')
  assert.equal(runsOf(line).length, 2)
  assert.equal(runsOf(area).length, 2)
  for (const run of runsOf(area)) assert.match(run, / Z$/)
})

test('a series that goes takes its area with it', async () => {
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4])])
  const svg = await draw([series('a', '#ff0000', [1, 2])])
  assert.deepEqual(kinds(svg), ['area', 'line'])
  assert.equal(svg.querySelector('.ud-area').nextElementSibling.getAttribute('stroke'), '#ff0000')
})

test('a series added in front still leaves one area per line', async () => {
  await draw([series('a', '#ff0000', [1, 2])])
  const svg = await draw([series('new', '#0000ff', [5, 6]), series('a', '#ff0000', [1, 2])])
  assert.deepEqual(kinds(svg), ['area', 'line', 'area', 'line'])
  const strokes = Array.from(svg.querySelectorAll('.ud-area')).map((a) => a.nextElementSibling.getAttribute('stroke'))
  assert.deepEqual(strokes, ['#0000ff', '#ff0000'])
})

test('a lone sample has a dot for a line and no area at all', async () => {
  const svg = await draw([series('a', '#ff0000', [7])])
  assert.match(svg.querySelector('.chart-line').getAttribute('d'), /h0$/)
  assert.ok(svg.querySelector('.ud-area') === null, 'a lone sample was given an area')
})

test('two charts on one page never share a gradient id', async () => {
  const both = h('div', null, panel([series('a', '#ff0000', [1, 2])]), panel([series('a', '#ff0000', [1, 2])]))
  view = await render(both)
  const ids = Array.from(document.querySelectorAll('linearGradient')).map((g) => g.id)
  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1])
})

// --- Separate --------------------------------------------------------------

const button = () => document.querySelector('.ud-separate-btn')
const overlay = () => document.querySelector('.ud-chart-overlay')

test('the Separate control appears for two series, beside the chart, and goes for one', async () => {
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4])])
  assert.equal(button().textContent, '▤ Separate (2)')
  // A child of the panel, so it is positioned against the panel's corner.
  assert.ok(button().parentElement.classList.contains('panel'))
  await draw([series('a', '#ff0000', [1, 2])])
  assert.ok(button() === null, 'the Separate control stayed for one series')
})

test('the window has one facet per series, on the merged chart’s scale', async () => {
  const svg = await draw([series('a', '#ff0000', [1, 2, 3]), series('b', '#00ff00', [30, 20, 10])])
  await click(button())
  assert.equal(button().getAttribute('aria-expanded'), 'true')
  assert.equal(overlay().querySelector('.ud-chart-title').textContent, 'CPU — 2 series')
  const facets = overlay().querySelectorAll('.ud-facet')
  assert.equal(facets.length, 2)
  const merged = Array.from(svg.querySelectorAll('.chart-line')).map((l) => l.getAttribute('d'))
  facets.forEach((facet, i) => {
    const lines = facet.querySelectorAll('.chart-line')
    assert.equal(lines.length, 1, 'a facet draws its own series and no other')
    // The same path data: the same scale, so separated series stay comparable.
    assert.equal(lines[0].getAttribute('d'), merged[i])
    assert.equal(facet.querySelector('svg').getAttribute('viewBox'), `0 0 400 ${HEIGHT}`)
    assert.ok(facet.querySelector('.ud-area'))
  })
  // And it is outside the panel, over the page.
  assert.ok(overlay().parentElement === document.body, 'the window is not over the page')
})

test('the window keeps up with the chart behind it', async () => {
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4])])
  await click(button())
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4]), series('c', '#0000ff', [5, 6])])
  assert.equal(overlay().querySelectorAll('.ud-facet').length, 3)
})

test('the window is modal: focus moves in, Escape closes it, focus comes back', async () => {
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4])])
  button().focus()
  await click(button())
  assert.ok(document.activeElement === overlay().querySelector('.ud-chart-close'), 'focus did not move into the window')

  // Tab goes round inside the window rather than out to the page.
  await inAct(() => {
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
  })
  assert.ok(overlay().contains(document.activeElement))

  // Escape is the window's: nothing further down the page sees it.
  let reachedPage = false
  const onPage = () => {
    reachedPage = true
  }
  document.body.addEventListener('keydown', onPage)
  await inAct(() => {
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  document.body.removeEventListener('keydown', onPage)
  assert.ok(overlay() === null, 'the window is still open')
  assert.equal(reachedPage, false)
  assert.ok(document.activeElement === button(), 'focus did not come back to the Separate button')
})

test('clicking the ground closes the window; clicking the window does not', async () => {
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4])])
  await click(button())
  const down = (el) =>
    inAct(() => {
      el.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
  await down(overlay().querySelector('.ud-chart-window'))
  assert.ok(overlay())
  await down(overlay())
  assert.ok(overlay() === null, 'the window is still open')
})

test('the window closes when a refresh leaves one series, and stays closed', async () => {
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4])])
  await click(button())
  await draw([series('a', '#ff0000', [1, 2])])
  assert.ok(overlay() === null, 'the window is still open')
  await draw([series('a', '#ff0000', [1, 2]), series('b', '#00ff00', [3, 4])])
  assert.ok(overlay() === null, 'the window sprang back open on its own')
})

test('a facet reads out the sample under the cursor', async () => {
  await draw([series('a', '#ff0000', [10, 20, 30]), series('b', '#00ff00', [1, 2, 3])])
  await click(button())
  const facet = overlay().querySelector('.ud-facet')
  const svg = facet.querySelector('svg')
  svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: HEIGHT, right: 400, bottom: HEIGHT })
  // The right-hand edge: the last sample.
  await inAct(() => {
    svg.dispatchEvent(new window.PointerEvent('pointermove', { bubbles: true, clientX: 399, clientY: 50 }))
  })
  const readout = facet.querySelector('.ud-facet-readout')
  assert.ok(readout, 'no readout under the cursor')
  assert.match(readout.textContent, /30/)
  assert.ok(facet.querySelector('.ud-facet-hover circle'))
  // React makes its pointerleave out of the browser's pointerout.
  await inAct(() => {
    svg.dispatchEvent(new window.PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }))
  })
  // Asserted as a boolean: a failing comparison would try to print a jsdom
  // element, which is the whole document.
  assert.ok(!facet.querySelector('.ud-facet-readout'), 'the readout stayed after the cursor left')
})
