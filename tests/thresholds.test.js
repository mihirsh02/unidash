// Which line a server is judged against: its row's effective thresholds, the
// fixed THRESHOLDS for a row without them, and the editor's parsing, which
// has to refuse what the API refuses (backend models.ThresholdLevel).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { THRESHOLDS } from '../src/config.js'
import {
  METRICS,
  ROLES,
  ROLE_DEFAULTS,
  formOf,
  parseOverrides,
  resolveThresholds,
  roleDefaults,
  roleLabel,
  thresholdsFor,
} from '../src/lib/thresholds.js'

test('every role the select offers has a line for every metric, warn below crit', () => {
  assert.deepEqual(Object.keys(ROLE_DEFAULTS), ROLES.map((r) => r.id))
  for (const [role, table] of Object.entries(ROLE_DEFAULTS)) {
    assert.deepEqual(Object.keys(table), METRICS.map((m) => m.id), role)
    for (const [metric, { warn, crit }] of Object.entries(table)) assert.ok(warn < crit, `${role}.${metric}`)
  }
})

test('a general server is held to the old fixed lines', () => {
  assert.deepEqual(ROLE_DEFAULTS.general, THRESHOLDS)
})

test('an unknown or missing role reads as general, as it does in the API', () => {
  assert.equal(roleDefaults('mainframe'), ROLE_DEFAULTS.general)
  assert.equal(roleDefaults(undefined), ROLE_DEFAULTS.general)
  assert.equal(roleLabel('mainframe'), 'General')
  assert.equal(roleLabel('file'), 'File / backup')
})

test("a row's effective thresholds are what it is coloured by", () => {
  const db = { effective_thresholds: { ...ROLE_DEFAULTS.database } }
  assert.deepEqual(thresholdsFor(db, 'memory'), { warn: 95, crit: 98 })
})

test('a row without them - an older API, a remembered reading - falls back to THRESHOLDS', () => {
  assert.equal(thresholdsFor({}, 'memory'), THRESHOLDS.memory)
  assert.equal(thresholdsFor(null, 'disk'), THRESHOLDS.disk)
  assert.equal(thresholdsFor({ effective_thresholds: { cpu: { warn: 'x' } } }, 'cpu'), THRESHOLDS.cpu)
})

test("resolving mirrors the backend: the role's lines, replaced whole metric by metric", () => {
  const got = resolveThresholds('database', { cpu: null, memory: null, disk: { warn: 70, crit: 90 } })
  assert.deepEqual(got, { cpu: { warn: 85, crit: 95 }, memory: { warn: 95, crit: 98 }, disk: { warn: 70, crit: 90 } })
  assert.deepEqual(resolveThresholds('web', null), ROLE_DEFAULTS.web)
  // A copy, so an optimistic edit cannot write into the table.
  resolveThresholds('general', null).cpu.warn = 1
  assert.equal(ROLE_DEFAULTS.general.cpu.warn, 80)
})

test('a blank form is no overrides at all', () => {
  assert.deepEqual(parseOverrides(formOf(null), 'general'), { value: null, errors: {} })
})

test('a metric typed in full is sent whole, the rest as null', () => {
  const form = { ...formOf(null), memory: { warn: '90', crit: '97.5' } }
  assert.deepEqual(parseOverrides(form, 'database'), {
    value: { cpu: null, memory: { warn: 90, crit: 97.5 }, disk: null },
    errors: {},
  })
})

test("one line typed takes the other from the role, because the API keeps a metric's pair together", () => {
  const form = { ...formOf(null), disk: { warn: '90', crit: '' } }
  assert.deepEqual(parseOverrides(form, 'file').value.disk, { warn: 90, crit: 97 })
  assert.deepEqual(parseOverrides({ ...formOf(null), cpu: { warn: '', crit: '99' } }, 'general').value.cpu, {
    warn: 80,
    crit: 99,
  })
})

test('what the API would refuse is named beside the metric instead', () => {
  const above = parseOverrides({ ...formOf(null), memory: { warn: '97', crit: '90' } }, 'general')
  assert.match(above.errors.memory, /below the critical/)
  const equal = parseOverrides({ ...formOf(null), cpu: { warn: '90', crit: '90' } }, 'general')
  assert.match(equal.errors.cpu, /below the critical/)
  const range = parseOverrides({ ...formOf(null), disk: { warn: '50', crit: '150' } }, 'general')
  assert.match(range.errors.disk, /0 to 100/)
  const text = parseOverrides({ ...formOf(null), disk: { warn: 'lots', crit: '' } }, 'general')
  assert.match(text.errors.disk, /0 to 100/)
  // Only as high as the role's own crit when the other line is left blank.
  const implied = parseOverrides({ ...formOf(null), memory: { warn: '96', crit: '' } }, 'general')
  assert.match(implied.errors.memory, /below the critical/)
})

test('the form of stored overrides is their numbers as text, blank where there are none', () => {
  assert.deepEqual(formOf({ cpu: null, memory: { warn: 90, crit: 97 }, disk: null }), {
    cpu: { warn: '', crit: '' },
    memory: { warn: '90', crit: '97' },
    disk: { warn: '', crit: '' },
  })
})
