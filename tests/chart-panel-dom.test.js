// The server page's chart panel: a chart with nothing to draw is left out,
// except while its very first answer is on the way.
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { installDom, render } from './support/dom.js'

let h
let ChartPanel
const cleanups = []

before(async () => {
  installDom()
  ;({ createElement: h } = await import('react'))
  ;({ ChartPanel } = await import('../src/components/serverDetail/panels.jsx'))
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()()
  document.body.innerHTML = ''
})

const WINDOW = { start: 1_700_000_000, end: 1_700_000_060, step: 60 }

async function panel(reading) {
  const view = await render(h(ChartPanel, { title: 'Memory temperatures', unit: 'celsius', color: '#5aa9ff', reading: { window: WINDOW, error: null, ...reading } }))
  cleanups.push(view.unmount)
  return view.container.querySelector('.chart-panel')
}

test('an empty chart holds its place only until the first answer', async () => {
  assert.ok(await panel({ data: [], loading: true, answered: false }), 'first load: the grid does not jump')
  assert.equal(await panel({ data: [], loading: false, answered: true }), null, 'answered empty: left out')
})

test('an empty chart stays out while a refresh is in flight', async () => {
  // Every refresh moves the window, so `loading` is true on every tick; the
  // memory-temperature chart of a laptop without a DIMM sensor came back for
  // each one and went again when the empty answer landed.
  assert.equal(await panel({ data: [], loading: true, answered: true }), null)
})

test('a chart with data is drawn, refreshing or not', async () => {
  const data = [{ metric: { sensor: 'DIMM 1' }, points: [{ t: 1_700_000_000_000, v: 41 }, { t: 1_700_000_060_000, v: 42 }] }]
  assert.ok(await panel({ data, loading: true, answered: true }))
  assert.ok(await panel({ data, loading: false, answered: true }))
})

test('an error is shown rather than hidden', async () => {
  const el = await panel({ data: [], loading: false, answered: true, error: 'Prometheus did not answer' })
  assert.match(el.textContent, /Prometheus did not answer/)
})
