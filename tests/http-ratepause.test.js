import { test } from 'node:test'
import assert from 'node:assert/strict'
import { send, resetRatePause } from '../src/lib/http.js'
import { BACKGROUND_HEADER } from '../src/lib/background.js'

const bg = { headers: { [BACKGROUND_HEADER]: '1' } }
const reply = (status, headers = {}) => async () => new Response('{}', { status, headers })

test('a 429 pauses background polls until Retry-After, as aborts; a click still goes out', async () => {
  resetRatePause()
  let calls = 0
  globalThis.fetch = async (...a) => (calls++, reply(429, { 'Retry-After': '30' })(...a))
  await assert.rejects(send('/x', bg, (e) => e), { name: 'AbortError' })
  await assert.rejects(send('/x', bg, (e) => e), { name: 'AbortError' })
  assert.equal(calls, 1, 'the second poll never left the page')
  globalThis.fetch = reply(200)
  assert.equal((await send('/x', {}, (e) => e)).status, 200, 'not background: sent anyway')
  resetRatePause()
  assert.equal((await send('/x', bg, (e) => e)).status, 200)
})
