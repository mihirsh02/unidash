import { test } from 'node:test'
import assert from 'node:assert/strict'
import { noReadingsReason } from '../src/lib/temperatureReason.js'

test('an empty Temperatures panel says why, in the agent’s words', () => {
  assert.equal(noReadingsReason([]), null)
  const r = noReadingsReason([
    { metric: { library: 'native', sources: 'none', note: 'ipmi: BMC driver running' } },
    { metric: { state: 'error', reason: 'no Microsoft_IPMI instance' } },
  ])
  assert.match(r, /Sources that answered: none\./)
  assert.match(r, /BMC could not be read: no Microsoft_IPMI instance/)
  assert.match(noReadingsReason([{ metric: { library: 'native', sources: 'none', note: 'ipmi: no BMC driver' } }]), /Ipmi: no BMC driver\./)
})
