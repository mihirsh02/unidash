// Where a chart's line breaks, and the area under it: lib/chartGeometry.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GAP_FACTOR,
  areaPath,
  describeChart,
  inferStep,
  linePath,
  parseLinePath,
  segmentPoints,
} from '../src/lib/chartGeometry.js'

const pts = (...ts) => ts.map((t) => ({ t, v: t }))

test('segmentPoints keeps an unbroken series as one run', () => {
  assert.deepEqual(segmentPoints(pts(0, 10, 20, 30), 10), [pts(0, 10, 20, 30)])
})

test('segmentPoints breaks where a gap is wider than GAP_FACTOR steps, and only there', () => {
  assert.equal(GAP_FACTOR, 1.5)
  // 15 is exactly 1.5 steps: late, not missing.
  assert.deepEqual(segmentPoints(pts(0, 10, 25, 35), 10), [pts(0, 10, 25, 35)])
  // An outage between 20 and 60, and a lone reading at 100 between two more.
  assert.deepEqual(segmentPoints(pts(0, 10, 20, 60, 70, 100, 140), 10), [
    pts(0, 10, 20),
    pts(60, 70),
    pts(100),
    pts(140),
  ])
})

test('without a step the typical spacing is inferred, and outages do not drag it up', () => {
  assert.equal(inferStep(pts(0, 10, 20, 30, 300)), 10)
  assert.equal(inferStep(pts(5)), null)
  assert.deepEqual(segmentPoints(pts(0, 10, 20, 300, 310)), [pts(0, 10, 20), pts(300, 310)])
  assert.deepEqual(segmentPoints([]), [])
  assert.deepEqual(segmentPoints(pts(7)), [pts(7)])
})

test('linePath lifts the pen for each run and draws a lone sample as a dot', () => {
  const id = (n) => n
  const d = linePath([pts(0, 10), pts(40)], id, id)
  assert.equal(d, 'M0,0 L10,10 M40,40 h0')
})

test('parseLinePath reads back what linePath wrote', () => {
  const id = (n) => n
  const runs = [pts(0, 10, 20), pts(40), pts(60, 70.5)]
  const back = parseLinePath(linePath(runs, id, id))
  assert.deepEqual(back, [
    [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 20 }],
    [{ x: 40, y: 40 }],
    [{ x: 60, y: 60 }, { x: 70.5, y: 70.5 }],
  ])
  assert.deepEqual(parseLinePath(''), [])
  assert.deepEqual(parseLinePath(null), [])
})

test('areaPath closes each run to the baseline separately and skips lone points', () => {
  const runs = [
    [{ x: 0, y: 5 }, { x: 10, y: 6 }],
    [{ x: 40, y: 7 }],
    [{ x: 60, y: 1 }, { x: 70, y: 2 }],
  ]
  assert.equal(areaPath(runs, 100), 'M0,5 L10,6 L10,100 L0,100 Z M60,1 L70,2 L70,100 L60,100 Z')
  assert.equal(areaPath([[{ x: 1, y: 1 }]], 100), null)
  assert.equal(areaPath([], 100), null)
})

test('describeChart names each series with its latest, lowest and highest reading', () => {
  const text = describeChart(
    [{ name: 'CPU', points: [{ t: 0, v: 20 }, { t: 1, v: 80 }, { t: 2, v: 50 }] }],
    'percent'
  )
  assert.match(text, /^Chart of 1 series\. CPU: latest /)
  assert.match(text, /low .*20/)
  assert.match(text, /high .*80/)
  assert.equal(describeChart([], 'percent'), 'Chart with no data')
})
