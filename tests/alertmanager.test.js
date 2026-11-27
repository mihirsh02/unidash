// The pure half of the Alertmanager client: flattening an API alert and
// ordering alerts for display.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ALERT_SEVERITY_RANK, alertsForFleet, compareAlerts, isPipelineHeartbeat, normalizeAlert, normalizeAlertBase } from '../src/lib/alertmanager.js'

const apiAlert = (over = {}) => ({
  fingerprint: 'fp1',
  labels: { alertname: 'ServerDown', severity: 'Critical', instance: '10.0.0.1:9100', server_name: 'app-01', server_id: 'a' },
  annotations: { summary: 'app-01 is unreachable' },
  startsAt: '2026-01-01T00:00:00Z',
  status: { state: 'active', silencedBy: [], inhibitedBy: [] },
  ...over,
})

test('normalizeAlert flattens labels, lower-cases severity and prefers server_name', () => {
  const a = normalizeAlert(apiAlert())
  assert.equal(a.fingerprint, 'fp1')
  assert.equal(a.name, 'ServerDown')
  assert.equal(a.severity, 'critical')
  assert.equal(a.host, 'app-01')
  assert.equal(a.instance, '10.0.0.1:9100')
  assert.equal(a.summary, 'app-01 is unreachable')
  assert.equal(a.startsAt, Date.parse('2026-01-01T00:00:00Z'))
  assert.equal(a.state, 'active')
  assert.equal(a.labels.server_id, 'a')
})

test('normalizeAlert collapses the status object into one state', () => {
  assert.equal(normalizeAlert(apiAlert({ status: { state: 'suppressed', silencedBy: ['s1'], inhibitedBy: [] } })).state, 'silenced')
  assert.equal(normalizeAlert(apiAlert({ status: { state: 'suppressed', silencedBy: [], inhibitedBy: ['big'] } })).state, 'inhibited')
  // Silenced wins when both apply: it is the decision a person made.
  assert.equal(normalizeAlert(apiAlert({ status: { state: 'suppressed', silencedBy: ['s1'], inhibitedBy: ['big'] } })).state, 'silenced')
  assert.equal(normalizeAlert(apiAlert({ status: {} })).state, 'active')
})

test('normalizeAlert tolerates a sparse alert', () => {
  const a = normalizeAlert({ labels: { alertname: 'X', instance: 'h:1' } })
  assert.equal(a.fingerprint, 'X|h:1', 'a stable stand-in when Alertmanager sends none')
  assert.equal(a.severity, '')
  assert.equal(a.host, 'h:1', 'instance stands in for a missing server_name')
  assert.equal(a.summary, null)
  assert.equal(a.startsAt, null)
  assert.equal(normalizeAlert(undefined).name, 'alert')
  assert.equal(normalizeAlert({ annotations: { description: 'd' } }).summary, 'd', 'description is the fallback summary')
})

test('compareAlerts orders worst first, muted after active, then longest-firing first', () => {
  const at = (iso) => Date.parse(iso)
  const alerts = [
    { fingerprint: 'w-new', severity: 'warning', state: 'active', startsAt: at('2026-01-01T02:00:00Z') },
    { fingerprint: 'c-silenced', severity: 'critical', state: 'silenced', startsAt: at('2026-01-01T00:00:00Z') },
    { fingerprint: 'none', severity: '', state: 'active', startsAt: at('2026-01-01T00:00:00Z') },
    { fingerprint: 'w-old', severity: 'warning', state: 'active', startsAt: at('2026-01-01T01:00:00Z') },
    { fingerprint: 'c-active', severity: 'critical', state: 'active', startsAt: at('2026-01-01T03:00:00Z') },
    { fingerprint: 'info', severity: 'info', state: 'active', startsAt: null },
  ]
  assert.deepEqual(
    [...alerts].sort(compareAlerts).map((a) => a.fingerprint),
    ['c-active', 'c-silenced', 'w-old', 'w-new', 'info', 'none']
  )
})

test('ALERT_SEVERITY_RANK ranks critical over warning over info', () => {
  assert.ok(ALERT_SEVERITY_RANK.critical > ALERT_SEVERITY_RANK.warning)
  assert.ok(ALERT_SEVERITY_RANK.warning > ALERT_SEVERITY_RANK.info)
  assert.ok(ALERT_SEVERITY_RANK.info > 0, 'an unlisted severity (0) ranks below every listed one')
})

test('alertsForFleet hides alerts for machines the inventory has parked', () => {
  const alerts = [
    { fingerprint: 'a', labels: { server_id: 'active' } },
    { fingerprint: 'b', labels: { server_id: 'inactive' } },
    { fingerprint: 'c', labels: { server_id: 'unknown-to-inventory' } },
    { fingerprint: 'd', labels: {} },
  ]
  const fleet = [
    { id: 'active', state: 'active' },
    { id: 'inactive', state: 'inactive' },
    { id: 'legacy' },
  ]
  assert.deepEqual(alertsForFleet(alerts, fleet).map((a) => a.fingerprint), ['a', 'c', 'd'])
  assert.equal(alertsForFleet(alerts, []), alerts, 'no inventory yet: nothing is hidden')
  assert.deepEqual(alertsForFleet([{ fingerprint: 'l', labels: { server_id: 'legacy' } }], fleet).length, 1, 'a row with no state is active')
})

test('the always-firing Watchdog is a pipeline heartbeat, not an alert for a person', () => {
  assert.equal(isPipelineHeartbeat({ labels: { alertname: 'Watchdog', severity: 'none' } }), true)
  assert.equal(isPipelineHeartbeat({ labels: { alertname: 'ServerDown', severity: 'critical' } }), false)
  assert.equal(isPipelineHeartbeat({}), false)
  assert.equal(isPipelineHeartbeat(null), false)
})

// The summary says the reading ("memory at 97%"); the rule's line rides beside
// it for the meta line, and is null for a rule that has none.
test('the threshold annotation is carried for the meta line', () => {
  const withLine = normalizeAlertBase({ labels: { alertname: 'HighMemoryWindows' }, annotations: { summary: 'mihir memory at 97%', threshold: '80%' } })
  assert.equal(withLine.summary, 'mihir memory at 97%')
  assert.equal(withLine.threshold, '80%')
  assert.equal(normalizeAlertBase({ labels: { alertname: 'ServerDown' }, annotations: {} }).threshold, null)
})
