// Folding Prometheus's ALERTS series into episodes (src/lib/alertHistory.js),
// and the History panel that draws them (src/components/AlertHistoryPanel.jsx).
import { test, before, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { countByServer, foldEpisodes, historyQuery, historyStep, timelineLanes } from '../src/lib/alertHistory.js'
import { installDom, render, inAct, click } from './support/dom.js'

const MIN = 60_000
const STEP = 300 // seconds
const T0 = Date.UTC(2026, 8, 26, 0, 0) // the range's start
const END = T0 + 24 * 60 * MIN

/** A series firing at every step from `from` to `to` (minutes after T0), inclusive. */
function series(metric, ...spans) {
  const points = []
  for (const [from, to] of spans) {
    for (let m = from; m <= to; m += STEP / 60) points.push({ t: T0 + m * MIN, v: 1 })
  }
  return { metric: { server_id: 's1', server_name: 'web-01', severity: 'warning', ...metric }, points }
}

const fold = (rows) => foldEpisodes(rows, { step: STEP, start: T0, end: END })

test('one run of samples is one episode, starting a step before the first', () => {
  const [e] = fold([series({ alertname: 'HighMemory' }, [60, 120])])
  assert.equal(e.alertname, 'HighMemory')
  assert.equal(e.from, T0 + 55 * MIN)
  assert.equal(e.to, T0 + 120 * MIN)
  assert.equal(e.duration, 65 * 60)
  assert.equal(e.firing, false)
  assert.equal(e.serverId, 's1')
})

test('a gap longer than a step and a half ends one episode and starts the next', () => {
  const episodes = fold([series({ alertname: 'HighMemory' }, [60, 90], [100, 120], [300, 310])])
  // 90 -> 100 is two steps: a real gap. Newest first.
  assert.deepEqual(episodes.map((e) => [e.from, e.to]), [
    [T0 + 295 * MIN, T0 + 310 * MIN],
    [T0 + 95 * MIN, T0 + 120 * MIN],
    [T0 + 55 * MIN, T0 + 90 * MIN],
  ])
})

test('an alert still firing at the end of the range has no end', () => {
  const [e] = fold([series({ alertname: 'DiskFull' }, [1380, 1440])])
  assert.equal(e.firing, true)
  assert.equal(e.to, null)
  assert.equal(e.duration, (END - e.from) / 1000)
})

test('several alerts are several lanes, sorted newest first', () => {
  const episodes = fold([
    series({ alertname: 'HighMemory' }, [60, 90]),
    series({ alertname: 'HighCpu' }, [70, 80]),
    series({ alertname: 'ServerDown', severity: 'critical' }, [200, 210]),
  ])
  assert.deepEqual(episodes.map((e) => e.alertname), ['ServerDown', 'HighCpu', 'HighMemory'])
})

test('a severity that changes mid-episode is one episode at the worst severity', () => {
  const episodes = fold([
    series({ alertname: 'DiskFull', severity: 'warning' }, [60, 120]),
    series({ alertname: 'DiskFull', severity: 'critical' }, [90, 100]),
  ])
  assert.equal(episodes.length, 1)
  assert.equal(episodes[0].severity, 'critical')
  assert.equal(episodes[0].to, T0 + 120 * MIN)
})

test('a rename splits the series but not the episode', () => {
  const episodes = fold([
    series({ alertname: 'HighMemory', server_name: 'old' }, [60, 80]),
    series({ alertname: 'HighMemory', server_name: 'new' }, [85, 100]),
  ])
  assert.equal(episodes.length, 1)
})

test('an episode already under way when the range starts begins at the start', () => {
  const [e] = fold([series({ alertname: 'HighMemory' }, [0, 20])])
  assert.equal(e.from, T0)
})

test('zero and missing samples are not firing', () => {
  const row = series({ alertname: 'HighMemory' }, [60, 70])
  row.points.push({ t: T0 + 400 * MIN, v: 0 })
  assert.equal(fold([row]).length, 1)
  assert.deepEqual(fold([]), [])
  assert.deepEqual(foldEpisodes(null, { step: STEP, end: END }), [])
})

test('episodes are counted per server', () => {
  const episodes = fold([
    series({ alertname: 'HighMemory' }, [60, 70], [200, 210]),
    series({ alertname: 'HighMemory', server_id: 's2' }, [60, 70]),
  ])
  const counts = countByServer(episodes)
  assert.equal(counts.get('s1'), 2)
  assert.equal(counts.get('s2'), 1)
})

test('the timeline has a lane per alert and bars placed by time', () => {
  const episodes = fold([series({ alertname: 'HighMemory' }, [715, 720]), series({ alertname: 'HighCpu' }, [0, 5])])
  const lanes = timelineLanes(episodes, { start: T0, end: END })
  assert.deepEqual(lanes.map((l) => l.alertname), ['HighCpu', 'HighMemory'])
  const bar = lanes[1].bars[0]
  assert.ok(Math.abs(bar.x - 710 / 1440) < 1e-9)
  assert.ok(Math.abs(bar.width - 10 / 1440) < 1e-9)
  // A blip is never thinner than the floor, so it still shows on a month.
  const [blip] = timelineLanes([{ ...episodes[0], from: T0, to: T0 + 1000 }], { start: T0, end: T0 + 30 * 86400_000 })[0].bars
  assert.equal(blip.width, 0.004)
  assert.deepEqual(timelineLanes(episodes, { start: END, end: END }), [])
})

test('the query asks for firing alerts over each step, for one server', () => {
  assert.equal(
    historyQuery('abc123', 240),
    'max by (alertname, server_id, server_name, severity) (max_over_time(ALERTS{alertstate="firing",server_id="abc123"}[240s]))'
  )
  assert.match(historyQuery(null, 60), /\(ALERTS\{alertstate="firing"\}\[60s\]\)/)
  assert.equal(historyStep(24 * 60), 240)
  assert.equal(historyStep(30 * 24 * 60), 7200)
  assert.equal(historyStep(10), 60)
})

// --- The panel ----------------------------------------------------------------

let h
let AlertHistoryPanel
let view = null
let asked = []

before(async () => {
  installDom()
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null
    // RefreshProvider's own feeds (targets, build info) ask too; they get an
    // empty answer and are not counted.
    if (!body?.ranges) return { ok: true, status: 200, json: async () => ({ status: 'success', data: {} }) }
    asked.push(body)
    const member = body.ranges.history
    const values = (from, to) => {
      const out = []
      for (let t = from; t <= to; t += Number(member.step)) out.push([t, '1'])
      return out
    }
    const reply = {
      history: {
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            { metric: { alertname: 'HighMemory', severity: 'warning', server_id: 'srv-1' }, values: values(member.start + 3 * Number(member.step), member.start + 6 * Number(member.step)) },
            { metric: { alertname: 'ServerDown', severity: 'critical', server_id: 'srv-1' }, values: values(member.end - 2 * Number(member.step), member.end) },
          ],
        },
      },
    }
    return { ok: true, status: 200, json: async () => reply }
  }
  ;({ createElement: h } = await import('react'))
  ;({ default: AlertHistoryPanel } = await import('../src/components/AlertHistoryPanel.jsx'))
})

afterEach(async () => {
  await view?.unmount()
  view = null
  asked = []
  document.body.innerHTML = ''
})

async function open() {
  const { RefreshProvider } = await import('../src/hooks/usePrometheus.js')
  view = await render(h(RefreshProvider, { refreshMs: 0 }, h(AlertHistoryPanel, { server: { id: 'srv-1', name: 'web-01' } })))
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 30)))
}

test('the panel lists episodes newest first, with the one still firing marked', async () => {
  await open()
  const rows = [...view.container.querySelectorAll('.history-row')]
  assert.equal(rows.length, 2)
  assert.match(rows[0].textContent, /ServerDown/)
  assert.match(rows[0].textContent, /still firing/)
  assert.match(rows[1].textContent, /HighMemory/)
  assert.match(rows[1].textContent, /warning/)
  assert.equal(view.container.querySelectorAll('.history-lane-name').length, 2)
  assert.equal(view.container.querySelectorAll('.history-lane-bars rect[height="8"]').length, 2)
})

test('it asks for its own range, a week by default, and 30 days on request', async () => {
  await open()
  const first = asked.at(-1).ranges.history
  assert.equal(first.end - first.start, 7 * 86400)
  assert.match(first.query, /server_id="srv-1"/)
  const month = [...view.container.querySelectorAll('.history-range-btn')].find((b) => b.textContent === '30d')
  await click(month)
  await inAct(() => new Promise((resolve) => setTimeout(resolve, 30)))
  const second = asked.at(-1).ranges.history
  assert.equal(second.end - second.start, 30 * 86400)
  assert.equal(month.getAttribute('aria-pressed'), 'true')
})
