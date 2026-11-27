// The Active alerts pipeline's pure half: flattening Prometheus's own rule
// alerts, and layering Alertmanager's silences on top of them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { alertKey, normalizeRuleAlert } from '../src/lib/prometheus.js'
import { compareAlerts, withAlertmanagerState } from '../src/lib/alertmanager.js'

const ruleAlert = (over = {}) => ({
  labels: { alertname: 'ServerDown', severity: 'critical', server_name: 'anish', server_id: 'a', os: 'windows' },
  annotations: { summary: 'anish is unreachable', description: 'Prometheus cannot scrape anish.' },
  state: 'firing',
  activeAt: '2026-09-13T20:11:01Z',
  value: '0e+00',
  ...over,
})

test('alertKey is the sorted labels, so the same labels always give the same key', () => {
  assert.equal(alertKey({ b: '2', a: '1' }), 'a=1|b=2')
  assert.equal(alertKey({ a: '1', b: '2' }), alertKey({ b: '2', a: '1' }))
  assert.equal(alertKey({}), '')
  assert.equal(alertKey(undefined), '')
})

// The API supplies a fingerprint when it has redacted the labels, because the
// label it removes - `instance` - is frequently the only thing separating two
// alerts. Three machines filling their C: drive are byte-identical without it,
// so the panel keyed three rows the same and anything grouping by fingerprint
// counted one alert where three were firing.
test('a server-supplied fingerprint wins over one built from the labels', () => {
  const a = normalizeRuleAlert(ruleAlert({ fingerprint: '3f1c9a0b22de4471' }))
  assert.equal(a.fingerprint, '3f1c9a0b22de4471')
})

test('alerts that differ only by a stripped label keep separate identities', () => {
  // What the API sends an anonymous caller: no `instance`, but a fingerprint
  // computed before it was removed.
  const redacted = (fingerprint) => ({
    labels: { alertname: 'DiskFillingUpWindows', server_name: 'mihir', volume: 'C:' },
    annotations: {}, state: 'firing', fingerprint,
  })
  const prints = ['aaa1', 'bbb2', 'ccc3'].map((f) => normalizeRuleAlert(redacted(f)).fingerprint)
  assert.equal(new Set(prints).size, 3)
  // Without the server's help these three are indistinguishable - which is
  // the bug, stated as a test.
  const bare = normalizeRuleAlert(redacted(undefined))
  const bareAgain = normalizeRuleAlert(redacted(undefined))
  assert.equal(bare.fingerprint, bareAgain.fingerprint)
})

test('normalizeRuleAlert matches the shape of an Alertmanager alert', () => {
  const a = normalizeRuleAlert(ruleAlert())
  assert.equal(a.name, 'ServerDown')
  assert.equal(a.severity, 'critical')
  assert.equal(a.host, 'anish')
  assert.equal(a.summary, 'anish is unreachable')
  assert.equal(a.startsAt, Date.parse('2026-09-13T20:11:01Z'))
  assert.equal(a.state, 'active', 'firing is what the panel calls active')
  assert.equal(a.fingerprint, alertKey(a.labels))
  assert.equal(a.labels.server_id, 'a')
})

test('normalizeRuleAlert keeps pending as its own state', () => {
  assert.equal(normalizeRuleAlert(ruleAlert({ state: 'pending' })).state, 'pending')
  const sparse = normalizeRuleAlert({ labels: { alertname: 'X' } })
  assert.equal(sparse.state, 'active')
  assert.equal(sparse.startsAt, null)
  assert.equal(sparse.host, null)
  assert.equal(normalizeRuleAlert(undefined).fingerprint, 'alert')
})

test('withAlertmanagerState leaves the list alone when Alertmanager is down or empty', () => {
  const rules = [normalizeRuleAlert(ruleAlert())]
  assert.equal(withAlertmanagerState(rules, null), rules)
  assert.equal(withAlertmanagerState(rules, []), rules)
})

test('withAlertmanagerState takes silences and the firing time from Alertmanager', () => {
  const rules = [normalizeRuleAlert(ruleAlert()), normalizeRuleAlert(ruleAlert({ state: 'pending', labels: { alertname: 'HighCPU', server_id: 'b' } }))]
  const held = [
    {
      fingerprint: 'am1',
      // Alertmanager adds the external label; every rule label is still there.
      labels: { alertname: 'ServerDown', severity: 'critical', server_name: 'anish', server_id: 'a', os: 'windows', monitor: 'unidash' },
      startsAt: '2026-09-13T20:12:01Z',
      status: { state: 'suppressed', silencedBy: ['s1'], inhibitedBy: [] },
    },
  ]
  const [down, cpu] = withAlertmanagerState(rules, held)
  assert.equal(down.state, 'silenced')
  assert.equal(down.startsAt, Date.parse('2026-09-13T20:12:01Z'), 'when it fired, not when it went pending')
  assert.equal(down.fingerprint, rules[0].fingerprint, 'identity stays the rule alert’s')
  assert.equal(cpu, rules[1], 'a pending alert is never held by Alertmanager and passes through')
})

test('withAlertmanagerState does not match on a subset of labels', () => {
  const rules = [normalizeRuleAlert(ruleAlert())]
  const held = [{ labels: { alertname: 'ServerDown', server_id: 'someone-else' }, status: { state: 'suppressed', silencedBy: ['s1'] } }]
  assert.equal(withAlertmanagerState(rules, held)[0].state, 'active')
})

test('withAlertmanagerState keeps an alert active when Alertmanager merely holds it', () => {
  const rules = [normalizeRuleAlert(ruleAlert())]
  const held = [{ labels: ruleAlert().labels, startsAt: '2026-09-13T20:12:01Z', status: { state: 'active', silencedBy: [], inhibitedBy: [] } }]
  const [a] = withAlertmanagerState(rules, held)
  assert.equal(a.state, 'active')
  assert.equal(a.startsAt, Date.parse('2026-09-13T20:12:01Z'))
})

test('compareAlerts puts firing before pending before silenced within a severity', () => {
  const alerts = [
    { fingerprint: 'silenced', severity: 'critical', state: 'silenced', startsAt: 1 },
    { fingerprint: 'pending', severity: 'critical', state: 'pending', startsAt: 1 },
    { fingerprint: 'firing', severity: 'critical', state: 'active', startsAt: 2 },
    { fingerprint: 'warn', severity: 'warning', state: 'active', startsAt: 0 },
  ]
  assert.deepEqual(
    [...alerts].sort(compareAlerts).map((a) => a.fingerprint),
    ['firing', 'pending', 'silenced', 'warn']
  )
})
